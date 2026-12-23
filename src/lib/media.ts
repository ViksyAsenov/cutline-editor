import {
  AudioBufferSource,
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  MkvOutputFormat,
  Output,
  Quality,
  StreamTarget,
} from "mediabunny";
import type {
  AnimatedProperty,
  MediaAsset,
  ProjectSettings,
  TimelineClip,
  TimelineTrack,
} from "../types";
import { clipDuration, clipEnd } from "../types";

const AUDIO_EXTENSIONS = /\.(mp3|wav|m4a|aac|ogg|flac|opus|aiff?)$/i;
const VIDEO_EXTENSIONS = /\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i;
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

export function inferAssetKind(file: File): "video" | "audio" | "image" {
  if (file.type.startsWith("audio/") || AUDIO_EXTENSIONS.test(file.name))
    return "audio";
  if (file.type.startsWith("image/") || IMAGE_EXTENSIONS.test(file.name))
    return "image";
  if (file.type.startsWith("video/") || VIDEO_EXTENSIONS.test(file.name))
    return "video";
  throw new Error(
    `Unsupported media type: ${file.name}. Choose a video, audio, or image file.`,
  );
}

export async function createMediaAsset(
  file: File,
  id: string,
): Promise<MediaAsset> {
  const kind = inferAssetKind(file);
  const url = URL.createObjectURL(file);

  try {
    if (kind === "image") {
      const image = new Image();
      image.src = url;
      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error(`Could not read image ${file.name}.`)),
          15000,
        );
        image.onload = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        image.onerror = () => {
          window.clearTimeout(timeout);
          reject(new Error(`This browser could not read ${file.name}.`));
        };
      });
      return {
        id,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
        mimeType: file.type || "image/*",
        kind,
        duration: 5,
        width: image.naturalWidth,
        height: image.naturalHeight,
        file,
        url,
        missing: false,
      };
    }

    const media = document.createElement(kind);
    media.preload = "metadata";
    media.src = url;
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(
        () => reject(new Error(`Could not read metadata for ${file.name}.`)),
        15000,
      );
      media.onloadedmetadata = () => {
        window.clearTimeout(timeout);
        resolve();
      };
      media.onerror = () => {
        window.clearTimeout(timeout);
        reject(new Error(`This browser could not read ${file.name}.`));
      };
    });

    const asset: MediaAsset = {
      id,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      mimeType: file.type || (kind === "video" ? "video/*" : "audio/*"),
      kind,
      duration: Number.isFinite(media.duration) ? media.duration : 0,
      width:
        kind === "video" ? (media as HTMLVideoElement).videoWidth : undefined,
      height:
        kind === "video" ? (media as HTMLVideoElement).videoHeight : undefined,
      file,
      url,
      missing: false,
    };
    media.removeAttribute("src");
    media.load();
    return asset;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export function revokeAssetUrl(asset: MediaAsset): void {
  if (asset.url) URL.revokeObjectURL(asset.url);
}

function fadeLevel(
  timeInClip: number,
  duration: number,
  fadeIn: number,
  fadeOut: number,
): number {
  let value = 1;
  const inDuration = Math.min(Math.max(0, fadeIn), duration);
  const outDuration = Math.min(Math.max(0, fadeOut), duration);
  if (inDuration > 0 && timeInClip < inDuration)
    value = Math.min(value, timeInClip / inDuration);
  if (outDuration > 0 && timeInClip > duration - outDuration) {
    value = Math.min(value, Math.max(0, (duration - timeInClip) / outDuration));
  }
  return Math.max(0, Math.min(1, value));
}

const ANIMATED_DEFAULTS: Record<AnimatedProperty, number> = {
  volume: 1,
  opacity: 1,
  scale: 100,
  rotation: 0,
  positionX: 0,
  positionY: 0,
};

/** Resolve a numeric clip property at a timeline time, linearly interpolating clip-local keyframes. */
export function getAnimatedValue(
  clip: TimelineClip,
  property: AnimatedProperty,
  timelineTime: number,
): number {
  const baseValue = Number(clip[property] ?? ANIMATED_DEFAULTS[property]);
  const frames = (clip.keyframes?.[property] ?? [])
    .slice()
    .sort((a, b) => a.time - b.time);
  if (!frames.length) return baseValue;

  const localTime = Math.max(
    0,
    Math.min(clipDuration(clip), timelineTime - clip.start),
  );
  const first = frames[0];
  if (localTime < first.time) {
    if (first.time <= 0.000001) return first.value;
    const progress = Math.max(0, Math.min(1, localTime / first.time));
    return baseValue + (first.value - baseValue) * progress;
  }
  const last = frames[frames.length - 1];
  if (localTime >= last.time) return last.value;

  for (let index = 0; index < frames.length - 1; index++) {
    const left = frames[index];
    const right = frames[index + 1];
    if (localTime < left.time || localTime > right.time) continue;
    const span = Math.max(0.000001, right.time - left.time);
    const progress = (localTime - left.time) / span;
    return left.value + (right.value - left.value) * progress;
  }
  return last.value;
}

function fitSize(
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
  rotation: number,
  scale: number,
) {
  const rotatedWidth =
    Math.abs(rotation % 180) === 90 ? sourceHeight : sourceWidth;
  const rotatedHeight =
    Math.abs(rotation % 180) === 90 ? sourceWidth : sourceHeight;
  const fit = Math.min(
    width / Math.max(1, rotatedWidth),
    height / Math.max(1, rotatedHeight),
  );
  const multiplier = fit * (scale / 100);
  return { width: sourceWidth * multiplier, height: sourceHeight * multiplier };
}

async function waitForVideo(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(
      () =>
        reject(
          new Error(`Timed out loading ${video.currentSrc || "a video"}.`),
        ),
      20000,
    );
    video.addEventListener(
      "loadeddata",
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    video.addEventListener(
      "error",
      () => {
        window.clearTimeout(timeout);
        reject(new Error("A video could not be decoded by this browser."));
      },
      { once: true },
    );
  });
}

async function waitForImage(image: HTMLImageElement): Promise<void> {
  if (image.complete && image.naturalWidth > 0) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(
      () => reject(new Error("Timed out loading an image.")),
      20000,
    );
    image.addEventListener(
      "load",
      () => {
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    image.addEventListener(
      "error",
      () => {
        window.clearTimeout(timeout);
        reject(new Error("An image could not be decoded by this browser."));
      },
      { once: true },
    );
  });
}

async function seekVideo(video: HTMLVideoElement, time: number): Promise<void> {
  const safeTime = Math.max(
    0,
    Math.min(time, Math.max(0, video.duration - 0.001)),
  );
  if (
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
    Math.abs(video.currentTime - safeTime) < 0.012
  )
    return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(
      () =>
        reject(
          new Error(
            "Seeking a video frame took too long. Try a shorter clip or a different source format.",
          ),
        ),
      12000,
    );
    const done = () => {
      window.clearTimeout(timeout);
      resolve();
    };
    video.addEventListener("seeked", done, { once: true });
    video.addEventListener(
      "error",
      () => {
        window.clearTimeout(timeout);
        reject(new Error("A video frame could not be decoded."));
      },
      { once: true },
    );
    video.currentTime = safeTime;
  });
}

function drawClip(
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  clip: TimelineClip,
  timelineTime: number,
  settings: ProjectSettings,
) {
  const duration = clipDuration(clip);
  const localTime = timelineTime - clip.start;
  const opacity =
    fadeLevel(localTime, duration, clip.fadeIn, clip.fadeOut) *
    getAnimatedValue(clip, "opacity", timelineTime);
  const rotation = getAnimatedValue(clip, "rotation", timelineTime);
  const scale = getAnimatedValue(clip, "scale", timelineTime);
  const positionX = getAnimatedValue(clip, "positionX", timelineTime);
  const positionY = getAnimatedValue(clip, "positionY", timelineTime);
  const dimensions = fitSize(
    sourceWidth,
    sourceHeight,
    settings.width,
    settings.height,
    rotation,
    scale,
  );

  context.save();
  context.globalAlpha = Math.max(0, Math.min(1, opacity));
  context.translate(
    settings.width / 2 + positionX,
    settings.height / 2 + positionY,
  );
  context.rotate((rotation * Math.PI) / 180);
  context.drawImage(
    source,
    -dimensions.width / 2,
    -dimensions.height / 2,
    dimensions.width,
    dimensions.height,
  );
  context.restore();
}

type TextLayout = {
  lines: string[];
  lineWidths: number[];
  width: number;
  height: number;
  lineHeight: number;
};
const textLayoutCache = new Map<string, TextLayout>();
let textMeasureContext: CanvasRenderingContext2D | null = null;

function getTextLayout(clip: TimelineClip): TextLayout {
  const size = Math.max(8, Math.min(800, clip.textFontSize ?? 96));
  const weight = Math.max(100, Math.min(900, clip.textFontWeight ?? 500));
  const family = clip.textFontFamily || "Segoe Print, Comic Sans MS, cursive";
  const content = clip.textContent || "Your text";
  const key = `${weight}|${size}|${family}|${content}`;
  const cached = textLayoutCache.get(key);
  if (cached) return cached;

  if (!textMeasureContext && typeof document !== "undefined") {
    textMeasureContext = document.createElement("canvas").getContext("2d");
  }
  const lines = content.split(/\r?\n/);
  const lineHeight = size * 1.2;
  if (!textMeasureContext) {
    return {
      lines,
      lineWidths: lines.map((line) =>
        Math.max(size * 0.6, line.length * size * 0.6),
      ),
      width: size * 4,
      height: lineHeight * lines.length,
      lineHeight,
    };
  }
  textMeasureContext.font = `${weight} ${size}px ${family}`;
  const lineWidths = lines.map(
    (line) => textMeasureContext!.measureText(line || " ").width,
  );
  const layout = {
    lines,
    lineWidths,
    width: Math.max(32, ...lineWidths) + size * 0.18,
    height: Math.max(lineHeight, lines.length * lineHeight) + size * 0.2,
    lineHeight,
  };
  textLayoutCache.set(key, layout);
  if (textLayoutCache.size > 256)
    textLayoutCache.delete(textLayoutCache.keys().next().value as string);
  return layout;
}

function getTextBaseDimensions(clip: TimelineClip) {
  const { width, height } = getTextLayout(clip);
  return { width, height };
}

/** Size of a text layer's selection rectangle in composition pixels, including its transform scale. */
export function getTextDimensions(
  clip: TimelineClip,
  _settings: ProjectSettings,
  timelineTime = clip.start,
) {
  const base = getTextBaseDimensions(clip);
  const scale = Math.max(
    0.05,
    getAnimatedValue(clip, "scale", timelineTime) / 100,
  );
  return { width: base.width * scale, height: base.height * scale };
}

/** Draws text overlays for both the live preview and final export. */
export function drawTextClip(
  context: CanvasRenderingContext2D,
  clip: TimelineClip,
  timelineTime: number,
  settings: ProjectSettings,
) {
  const content = clip.textContent ?? "Your text";
  if (!content.trim()) return;

  const fontSize = Math.max(8, Math.min(800, clip.textFontSize ?? 96));
  const fontWeight = Math.max(100, Math.min(900, clip.textFontWeight ?? 500));
  const fontFamily =
    clip.textFontFamily || "Segoe Print, Comic Sans MS, cursive";
  const alignment = clip.textAlign ?? "center";
  const animation = clip.textAnimation ?? "write-on";
  const animationDuration = Math.max(
    0.05,
    Math.min(clipDuration(clip), clip.textAnimationDuration ?? 2),
  );
  const elapsed = Math.max(0, timelineTime - clip.start);
  const progress =
    animation === "none"
      ? 1
      : Math.max(0, Math.min(1, elapsed / animationDuration));
  const layout = getTextLayout(clip);
  const { lines, lineWidths, width: maxWidth, lineHeight } = layout;
  const firstY = -((lines.length - 1) * lineHeight) / 2;
  const totalWidth = lineWidths.reduce(
    (total, width) => total + Math.max(1, width),
    0,
  );
  const totalCharacters = lines.reduce(
    (total, line) => total + Array.from(line).length,
    0,
  );
  let remainingWidth = totalWidth * progress;
  let remainingCharacters = Math.floor(totalCharacters * progress);

  const opacity =
    fadeLevel(
      timelineTime - clip.start,
      clipDuration(clip),
      clip.fadeIn,
      clip.fadeOut,
    ) * getAnimatedValue(clip, "opacity", timelineTime);
  const rotation = getAnimatedValue(clip, "rotation", timelineTime);
  const scale = getAnimatedValue(clip, "scale", timelineTime);
  const positionX = getAnimatedValue(clip, "positionX", timelineTime);
  const positionY = getAnimatedValue(clip, "positionY", timelineTime);

  context.save();
  context.globalAlpha = Math.max(0, Math.min(1, opacity));
  context.translate(
    settings.width / 2 + positionX,
    settings.height / 2 + positionY,
  );
  context.rotate((rotation * Math.PI) / 180);
  context.scale(Math.max(0.05, scale / 100), Math.max(0.05, scale / 100));
  context.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.fillStyle = clip.textColor || "#ffffff";
  context.shadowColor = "rgba(0,0,0,0.22)";
  context.shadowBlur = Math.max(0, fontSize * 0.025);
  context.shadowOffsetY = Math.max(0, fontSize * 0.012);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const width = Math.max(1, lineWidths[index]);
    const x =
      alignment === "left"
        ? -maxWidth / 2
        : alignment === "right"
          ? maxWidth / 2 - width
          : -width / 2;
    const y = firstY + index * lineHeight;

    if (animation === "write-on") {
      const visibleWidth = Math.max(0, Math.min(width, remainingWidth));
      remainingWidth -= width;
      if (visibleWidth <= 0) continue;
      context.save();
      // A subtly angled reveal edge makes the wipe read more like a pen moving
      // across a handwritten line than a rectangular subtitle fade.
      const lead = Math.min(fontSize * 0.12, visibleWidth * 0.35);
      context.beginPath();
      context.moveTo(x - 1, y - fontSize * 0.72);
      context.lineTo(x + visibleWidth + lead, y - fontSize * 0.72);
      context.lineTo(x + Math.max(0, visibleWidth - lead), y + fontSize * 0.72);
      context.lineTo(x - 1, y + fontSize * 0.72);
      context.closePath();
      context.clip();
      context.fillText(line, x, y);
      context.restore();
    } else if (animation === "typewriter") {
      const characters = Array.from(line);
      const count = Math.max(
        0,
        Math.min(characters.length, remainingCharacters),
      );
      remainingCharacters -= characters.length;
      if (count > 0)
        context.fillText(characters.slice(0, count).join(""), x, y);
    } else {
      context.fillText(line, x, y);
    }
  }
  context.restore();
}

function makeDownload(buffer: ArrayBuffer, filename: string, mimeType: string) {
  const blob = new Blob([buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function decodeAudioAssets(
  assets: MediaAsset[],
  clips: TimelineClip[],
  onProgress: (progress: number, message: string) => void,
): Promise<Map<string, AudioBuffer>> {
  const audioClips = clips.filter(
    (clip) =>
      clip.track === "audio" ||
      (clip.track === "video" &&
        clip.sourceAudioEnabled &&
        assets.some(
          (asset) => asset.id === clip.assetId && asset.kind === "video",
        )),
  );
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const decoded = new Map<string, AudioBuffer>();
  const uniqueIds = [...new Set(audioClips.map((clip) => clip.assetId))];
  const decodeContext = new AudioContext();

  try {
    for (let index = 0; index < uniqueIds.length; index++) {
      const asset = assetById.get(uniqueIds[index]);
      if (!asset?.file) continue;
      try {
        const bytes = await asset.file.arrayBuffer();
        const buffer = await decodeContext.decodeAudioData(bytes.slice(0));
        decoded.set(asset.id, buffer);
      } catch {
        // A video file may simply have no audio stream. Actual audio-only assets should report the decode error.
        if (asset.kind === "audio") {
          throw new Error(
            `Could not decode audio from ${asset.name}. Try converting it to MP3 or WAV first.`,
          );
        }
      }
      onProgress(
        0.08 + 0.12 * ((index + 1) / Math.max(1, uniqueIds.length)),
        "Preparing audio…",
      );
    }
  } finally {
    await decodeContext.close().catch(() => undefined);
  }

  return decoded;
}

async function* renderAudioMixChunks(
  decoded: Map<string, AudioBuffer>,
  clips: TimelineClip[],
  duration: number,
  onProgress: (progress: number, message: string) => void,
): AsyncGenerator<AudioBuffer> {
  const audioClips = clips.filter(
    (clip) =>
      clip.track === "audio" ||
      (clip.track === "video" && clip.sourceAudioEnabled),
  );
  const sampleRate = 48000;
  const totalSamples = Math.max(1, Math.ceil(duration * sampleRate));
  const chunkSamples = sampleRate * 10;
  const totalChunks = Math.ceil(totalSamples / chunkSamples);

  for (
    let chunkIndex = 0, sampleOffset = 0;
    sampleOffset < totalSamples;
    chunkIndex++, sampleOffset += chunkSamples
  ) {
    const samplesInChunk = Math.min(chunkSamples, totalSamples - sampleOffset);
    const chunkStart = sampleOffset / sampleRate;
    const chunkEnd = (sampleOffset + samplesInChunk) / sampleRate;
    const offline = new OfflineAudioContext(2, samplesInChunk, sampleRate);

    for (const clip of audioClips) {
      const buffer = decoded.get(clip.assetId);
      if (!buffer) continue;

      const clipLength = clipDuration(clip);
      const overlapStart = Math.max(chunkStart, clip.start);
      const overlapEnd = Math.min(chunkEnd, clipEnd(clip), duration);
      if (overlapEnd <= overlapStart) continue;

      const localStart = overlapStart - clip.start;
      const sourceOffset = clip.inPoint + localStart;
      const availableSourceDuration = Math.max(
        0,
        buffer.duration - sourceOffset,
      );
      const playDuration = Math.min(
        overlapEnd - overlapStart,
        availableSourceDuration,
      );
      if (playDuration <= 0.001) continue;

      const source = offline.createBufferSource();
      source.buffer = buffer;
      const gain = offline.createGain();
      const envelope = new Float32Array(256);
      for (let point = 0; point < envelope.length; point++) {
        const localTime =
          localStart + (point / (envelope.length - 1)) * playDuration;
        const timelineTime = clip.start + localTime;
        const volume = Math.max(
          0,
          Math.min(1, getAnimatedValue(clip, "volume", timelineTime)),
        );
        envelope[point] =
          volume * fadeLevel(localTime, clipLength, clip.fadeIn, clip.fadeOut);
      }

      const chunkOffset = overlapStart - chunkStart;
      gain.gain.setValueCurveAtTime(envelope, chunkOffset, playDuration);
      source.connect(gain);
      gain.connect(offline.destination);
      source.start(chunkOffset, sourceOffset, playDuration);
    }

    // Emit short, consecutive buffers instead of keeping a full-length audio mix in RAM.
    const mixedChunk = await offline.startRendering();
    onProgress(
      0.22 + 0.06 * ((chunkIndex + 1) / totalChunks),
      `Mixing audio segment ${chunkIndex + 1} of ${totalChunks}…`,
    );
    yield mixedChunk;
  }
}

export interface ExportOptions {
  projectName: string;
  assets: MediaAsset[];
  clips: TimelineClip[];
  tracks: TimelineTrack[];
  settings: ProjectSettings;
  onProgress: (progress: number, message: string) => void;
}

export async function exportTimeline({
  projectName,
  assets,
  clips,
  tracks,
  settings,
  onProgress,
}: ExportOptions): Promise<void> {
  const missing = assets.filter(
    (asset) =>
      clips.some((clip) => clip.assetId === asset.id) &&
      (!asset.file || !asset.url),
  );
  if (missing.length)
    throw new Error(
      `Relink missing media before exporting: ${missing.map((asset) => asset.name).join(", ")}`,
    );

  const duration = Math.max(
    settings.projectDuration || 0,
    clips.reduce((max, clip) => Math.max(max, clipEnd(clip)), 0),
  );
  if (duration <= 0)
    throw new Error("Add at least one clip to the timeline before exporting.");
  if (duration > 20 * 60)
    throw new Error(
      "For browser stability, export projects in sections shorter than 20 minutes.",
    );

  const maxQualityMaster = settings.exportMode === "max-quality-mkv";
  const outputExtension = maxQualityMaster ? ".mkv" : ".mp4";
  const outputMimeType = maxQualityMaster ? "video/x-matroska" : "video/mp4";

  // Call the save picker immediately during the click gesture; browsers require this.
  const pickerWindow = window as Window & {
    showSaveFilePicker?: (options?: unknown) => Promise<any>;
  };
  let writable: FileSystemWritableFileStream | null = null;
  let bufferTarget: BufferTarget | null = null;
  if (pickerWindow.showSaveFilePicker) {
    try {
      const handle = await pickerWindow.showSaveFilePicker({
        suggestedName: `${projectName.trim() || "cutline-export"}${outputExtension}`,
        types: [
          {
            description: maxQualityMaster ? "Matroska video" : "MP4 video",
            accept: { [outputMimeType]: [outputExtension] },
          },
        ],
      });
      writable = await handle.createWritable();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError")
        throw new Error("Export cancelled.");
      // Some browsers expose the API but do not permit it in the current context. Use a download instead.
      writable = null;
    }
  }

  const videoClips = clips.filter((clip) => clip.track === "video");
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const visualElements = new Map<string, HTMLVideoElement | HTMLImageElement>();

  try {
    onProgress(0.02, "Loading source videos and images…");
    for (const clip of videoClips) {
      const asset = assetById.get(clip.assetId);
      if (!asset?.url || visualElements.has(asset.id)) continue;
      if (asset.kind === "image") {
        const image = new Image();
        image.src = asset.url;
        await waitForImage(image);
        visualElements.set(asset.id, image);
      } else if (asset.kind === "video") {
        const video = document.createElement("video");
        video.preload = "auto";
        video.muted = true;
        video.playsInline = true;
        video.src = asset.url;
        video.load();
        await waitForVideo(video);
        visualElements.set(asset.id, video);
      }
    }

    const decodedAudio = await decodeAudioAssets(assets, clips, onProgress);
    const canvas = document.createElement("canvas");
    canvas.width = settings.width;
    canvas.height = settings.height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context)
      throw new Error("Could not create the video rendering canvas.");

    const videoSource = new CanvasSource(
      canvas,
      maxQualityMaster
        ? {
            codec: "vp9",
            quality: new Quality({ quantizer: 0 }),
            latencyMode: "quality",
            hardwareAcceleration: "prefer-software",
          }
        : {
            codec: "avc",
            quality: new Quality("very-high"),
            latencyMode: "quality",
            hardwareAcceleration: "prefer-hardware",
          },
    );
    const target = writable
      ? new StreamTarget(writable, { chunked: true })
      : (bufferTarget = new BufferTarget());
    const output = new Output({
      format: maxQualityMaster ? new MkvOutputFormat() : new Mp4OutputFormat(),
      target,
    });
    output.addVideoTrack(videoSource, { frameRate: settings.fps });

    let audioSource: AudioBufferSource | null = null;
    if (decodedAudio.size > 0) {
      audioSource = maxQualityMaster
        ? new AudioBufferSource({ codec: "pcm-f32" })
        : new AudioBufferSource({
            codec: "aac",
            quality: new Quality("very-high"),
          });
      output.addAudioTrack(audioSource);
    }
    output.setMetadataTags({
      title: projectName || "Cutline export",
      artist: "Cutline",
    });
    await output.start();

    if (audioSource) {
      for await (const audioChunk of renderAudioMixChunks(
        decodedAudio,
        clips,
        duration,
        onProgress,
      )) {
        await audioSource.add(audioChunk);
      }
      audioSource.close();
      onProgress(0.28, "Audio encoded. Rendering video…");
    }

    const totalFrames = Math.ceil(duration * settings.fps);
    for (let frame = 0; frame < totalFrames; frame++) {
      const time = frame / settings.fps;
      const activeClips = videoClips.filter(
        (clip) => time >= clip.start && time < clipEnd(clip),
      );
      context.fillStyle = settings.background;
      context.fillRect(0, 0, settings.width, settings.height);

      await Promise.all(
        activeClips.map(async (clip) => {
          const source = visualElements.get(clip.assetId);
          if (source instanceof HTMLVideoElement)
            await seekVideo(source, clip.inPoint + (time - clip.start));
        }),
      );

      const trackOrder = new Map(
        tracks
          .filter((track) => track.type === "video")
          .map((track, index) => [track.id, index]),
      );
      activeClips.sort(
        (a, b) =>
          (trackOrder.get(a.trackId) ?? 0) - (trackOrder.get(b.trackId) ?? 0),
      );
      for (const clip of activeClips) {
        if (clip.kind === "text") {
          drawTextClip(context, clip, time, settings);
          continue;
        }
        const source = visualElements.get(clip.assetId);
        const asset = assetById.get(clip.assetId);
        if (!source || !asset?.width || !asset.height) continue;
        drawClip(
          context,
          source,
          asset.width,
          asset.height,
          clip,
          time,
          settings,
        );
      }

      await videoSource.add(time, Math.min(1 / settings.fps, duration - time));
      if (
        frame % Math.max(1, Math.floor(settings.fps / 2)) === 0 ||
        frame === totalFrames - 1
      ) {
        onProgress(
          0.28 + 0.72 * ((frame + 1) / totalFrames),
          `Rendering frame ${frame + 1} of ${totalFrames}…`,
        );
      }
    }

    videoSource.close();
    await output.finalize();
    if (bufferTarget?.buffer) {
      makeDownload(
        bufferTarget.buffer,
        `${projectName.trim() || "cutline-export"}${outputExtension}`,
        outputMimeType,
      );
    }
    onProgress(1, "Export complete.");
  } finally {
    for (const source of visualElements.values()) {
      if (source instanceof HTMLVideoElement) {
        source.pause();
        source.removeAttribute("src");
        source.load();
      }
    }
  }
}

export function getTimelineDuration(clips: TimelineClip[]): number {
  return clips.reduce((max, clip) => Math.max(max, clipEnd(clip)), 0);
}

export function getFadeAmount(
  clip: TimelineClip,
  timelineTime: number,
): number {
  return fadeLevel(
    timelineTime - clip.start,
    clipDuration(clip),
    clip.fadeIn,
    clip.fadeOut,
  );
}
