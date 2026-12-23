import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DragEvent as ReactDragEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject,
} from "react";
import {
  AudioLines,
  Check,
  CircleHelp,
  Clapperboard,
  Download,
  Film,
  FolderOpen,
  Gauge,
  HardDrive,
  Image as ImageIcon,
  ImagePlus,
  Music2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Settings2,
  Split,
  Trash2,
  Type,
  Upload,
  Volume2,
  X,
} from "lucide-react";
import type {
  AnimatedProperty,
  ClipKeyframe,
  MediaAsset,
  ProjectFile,
  ProjectSettings,
  TimelineClip,
  TimelineTrack,
  TrackType,
} from "./types";
import {
  DEFAULT_SETTINGS,
  DEFAULT_TRACKS,
  clipDuration,
  clipEnd,
  makeId,
} from "./types";
import {
  createMediaAsset,
  drawTextClip,
  exportTimeline,
  getAnimatedValue,
  getFadeAmount,
  getTextDimensions,
  getTimelineDuration,
  inferAssetKind,
  revokeAssetUrl,
} from "./lib/media";
import "./styles.css";

const RESOLUTIONS = [
  { label: "1920 × 1080 · Full HD", width: 1920, height: 1080 },
  { label: "1280 × 720 · HD", width: 1280, height: 720 },
  { label: "1080 × 1920 · Vertical", width: 1080, height: 1920 },
  { label: "1080 × 1080 · Square", width: 1080, height: 1080 },
];
const PIXELS_PER_SECOND = 40;
const LABEL_WIDTH = 82;
const IMAGE_DEFAULT_DURATION = 5;
const HISTORY_LIMIT = 10;
const HISTORY_DEBOUNCE_MS = 450;

type EditorSnapshot = {
  projectName: string;
  clips: TimelineClip[];
  tracks: TimelineTrack[];
  settings: ProjectSettings;
};

type EditorHistory = {
  past: EditorSnapshot[];
  future: EditorSnapshot[];
  lastSnapshot: EditorSnapshot;
  lastSerialized: string;
  pendingBase: EditorSnapshot | null;
  timer: number | null;
};

function copySnapshot(snapshot: EditorSnapshot): EditorSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as EditorSnapshot;
}

function serializeSnapshot(snapshot: EditorSnapshot): string {
  return JSON.stringify(snapshot);
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, seconds || 0);
  const minutes = Math.floor(safe / 60);
  const remainder = safe - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${remainder.toFixed(2).padStart(5, "0")}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function bufferedAhead(media: HTMLMediaElement, time: number): number {
  for (let index = 0; index < media.buffered.length; index++) {
    const start = media.buffered.start(index);
    const end = media.buffered.end(index);
    if (time >= start - 0.15 && time <= end) return Math.max(0, end - time);
  }
  return 0;
}

/** Seek to a clip's start and wait until the browser has decoded enough data to begin playback. */
function waitForPlaybackBuffer(
  media: HTMLMediaElement,
  targetTime: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout = 0;
    const clean = () => {
      window.clearTimeout(timeout);
      media.removeEventListener("loadedmetadata", onReady);
      media.removeEventListener("loadeddata", onReady);
      media.removeEventListener("canplay", onReady);
      media.removeEventListener("progress", onReady);
      media.removeEventListener("seeked", onReady);
      media.removeEventListener("error", onError);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clean();
      if (error) reject(error);
      else resolve();
    };
    const isReady = () => {
      // A loaded frame at the old playhead is not enough: wait until the seek
      // has actually landed at the requested source time before declaring ready.
      if (Math.abs(media.currentTime - targetTime) > 0.2) return false;
      const remaining = Number.isFinite(media.duration)
        ? Math.max(0, media.duration - targetTime)
        : 1;
      return (
        media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ||
        (media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          (remaining < 0.45 || bufferedAhead(media, targetTime) >= 0.35))
      );
    };
    const onReady = () => {
      if (
        media.readyState >= HTMLMediaElement.HAVE_METADATA &&
        Math.abs(media.currentTime - targetTime) > 0.12
      ) {
        try {
          media.currentTime = targetTime;
        } catch {
          /* Wait for the browser to become seekable. */
        }
      }
      if (isReady()) finish();
    };
    const onError = () =>
      finish(
        new Error(
          "The browser could not decode one of the selected media files.",
        ),
      );

    media.preload = "auto";
    media.addEventListener("loadedmetadata", onReady);
    media.addEventListener("loadeddata", onReady);
    media.addEventListener("canplay", onReady);
    media.addEventListener("progress", onReady);
    media.addEventListener("seeked", onReady);
    media.addEventListener("error", onError);
    timeout = window.setTimeout(() => {
      // Some local files only report HAVE_CURRENT_DATA even though the target frame is usable.
      if (
        media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        Math.abs(media.currentTime - targetTime) <= 0.2
      )
        finish();
      else
        finish(
          new Error(
            "Media is still buffering. Try waiting a little longer or using a browser-friendly MP4/H.264 source.",
          ),
        );
    }, 15000);

    if (media.networkState === HTMLMediaElement.NETWORK_EMPTY) media.load();
    if (media.readyState >= HTMLMediaElement.HAVE_METADATA) {
      if (Math.abs(media.currentTime - targetTime) > 0.12) {
        try {
          media.currentTime = targetTime;
        } catch {
          /* loadedmetadata will retry. */
        }
      }
    }
    onReady();
  });
}

function snapClipStart(
  tentativeStart: number,
  clip: TimelineClip,
  allClips: TimelineClip[],
): { start: number; snapped: boolean } {
  const duration = clipDuration(clip);
  const threshold = 12 / PIXELS_PER_SECOND;
  let bestStart = tentativeStart;
  let bestDistance = threshold + 1;
  for (const other of allClips) {
    if (other.id === clip.id) continue;
    const edges = [other.start, clipEnd(other)];
    for (const edge of edges) {
      for (const movingOffset of [0, duration]) {
        const candidate = edge - movingOffset;
        const distance = Math.abs(candidate - tentativeStart);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestStart = candidate;
        }
      }
    }
  }
  return bestDistance <= threshold
    ? { start: Math.max(0, bestStart), snapped: true }
    : { start: Math.max(0, tentativeStart), snapped: false };
}

function upsertKeyframe(
  frames: ClipKeyframe[] | undefined,
  time: number,
  value: number,
  fps: number,
): ClipKeyframe[] {
  const next = (frames ?? []).map((frame) => ({ ...frame }));
  const tolerance = 0.5 / Math.max(1, fps);
  const index = next.findIndex(
    (frame) => Math.abs(frame.time - time) <= tolerance,
  );
  if (index >= 0) next[index] = { time, value };
  else next.push({ time, value });
  return next.sort((a, b) => a.time - b.time);
}

function hasKeyframeAtTime(
  frames: ClipKeyframe[] | undefined,
  time: number,
  fps: number,
): boolean {
  return (frames ?? []).some(
    (frame) => Math.abs(frame.time - time) <= 0.5 / Math.max(1, fps),
  );
}

function snapPlayheadTime(
  time: number,
  allClips: TimelineClip[],
): { time: number; snapped: boolean } {
  const threshold = 9 / PIXELS_PER_SECOND;
  let nearest = time;
  let nearestDistance = threshold + 1;
  // The playhead can snap to the timeline origin, clip boundaries, and
  // animation diamonds so timing edits can be lined up precisely.
  const snapPoints = [0];
  for (const clip of allClips) {
    snapPoints.push(clip.start, clipEnd(clip));
    for (const frames of Object.values(clip.keyframes ?? {})) {
      for (const frame of frames ?? [])
        snapPoints.push(clip.start + frame.time);
    }
  }
  for (const point of snapPoints) {
    const distance = Math.abs(point - time);
    if (distance < nearestDistance) {
      nearest = point;
      nearestDistance = distance;
    }
  }
  return nearestDistance <= threshold
    ? { time: Math.max(0, nearest), snapped: true }
    : { time, snapped: false };
}

function fitDimensions(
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
  const factor =
    Math.min(
      width / Math.max(1, rotatedWidth),
      height / Math.max(1, rotatedHeight),
    ) *
    (scale / 100);
  return { width: sourceWidth * factor, height: sourceHeight * factor };
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 20000);
}

function createClip(
  asset: MediaAsset,
  track: TrackType,
  trackId: string,
  start: number,
): TimelineClip {
  const duration =
    asset.kind === "image" ? IMAGE_DEFAULT_DURATION : asset.duration;
  return {
    id: makeId(),
    assetId: asset.id,
    track,
    trackId,
    start,
    inPoint: 0,
    outPoint: duration,
    volume: 1,
    opacity: 1,
    fadeIn: 0,
    fadeOut: 0,
    rotation: 0,
    scale: 100,
    positionX: 0,
    positionY: 0,
    sourceAudioEnabled: track === "video" && asset.kind === "video",
  };
}

function createTextClip(trackId: string, start: number): TimelineClip {
  const id = makeId();
  return {
    id,
    assetId: `text-${id}`,
    kind: "text",
    textContent: "Your text here",
    textFontFamily: "Segoe Print, Comic Sans MS, cursive",
    textFontSize: 96,
    textFontWeight: 500,
    textColor: "#ffffff",
    textAlign: "center",
    textAnimation: "write-on",
    textAnimationDuration: 2,
    track: "video",
    trackId,
    start: Math.max(0, start),
    inPoint: 0,
    outPoint: 5,
    volume: 1,
    opacity: 1,
    fadeIn: 0,
    fadeOut: 0,
    rotation: 0,
    scale: 100,
    positionX: 0,
    positionY: 0,
    sourceAudioEnabled: false,
  };
}

function makeTrack(type: TrackType, existing: TimelineTrack[]): TimelineTrack {
  const count = existing.filter((track) => track.type === type).length + 1;
  return {
    id: `${type}-${makeId()}`,
    name: `${type === "video" ? "Video" : "Audio"} ${count}`,
    type,
  };
}

function App() {
  const [projectName, setProjectName] = useState("Untitled project");
  const [assets, setAssets] = useState<MediaAsset[]>([]);
  const [tracks, setTracks] = useState<TimelineTrack[]>(DEFAULT_TRACKS);
  const [clips, setClips] = useState<TimelineClip[]>([]);
  const [settings, setSettings] = useState<ProjectSettings>(DEFAULT_SETTINGS);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [bufferingProgress, setBufferingProgress] = useState(0);
  const [status, setStatus] = useState(
    "Add a video, audio, or image file to begin.",
  );
  const [busy, setBusy] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportMessage, setExportMessage] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  const [imageReadyTick, setImageReadyTick] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);
  const [previewZoom, setPreviewZoom] = useState(100);
  const [autoKeyEnabled, setAutoKeyEnabled] = useState(false);
  const [playheadSnapped, setPlayheadSnapped] = useState(false);

  const mediaInputRef = useRef<HTMLInputElement>(null);
  const projectInputRef = useRef<HTMLInputElement>(null);
  const bulkRelinkRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const previewStageRef = useRef<HTMLDivElement>(null);
  const timelineScrollRef = useRef<HTMLDivElement>(null);
  const timelineContentRef = useRef<HTMLDivElement>(null);
  const assetsRef = useRef(assets);
  const videosRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const imagesRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const audiosRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const playheadRef = useRef(0);
  const scrubRef = useRef(false);
  const transportSnapRef = useRef(false);
  const playbackRequestRef = useRef(0);
  const prefetchingRef = useRef(false);
  const prefetchedUpcomingRef = useRef(new Set<string>());
  const pendingVideoSeekRef = useRef(new Set<string>());
  const pendingAudioSeekRef = useRef(new Set<string>());
  const metadataWaitRef = useRef(new Set<string>());
  const dataWaitRef = useRef(new Set<string>());
  const initialSnapshot: EditorSnapshot = {
    projectName,
    clips,
    tracks,
    settings,
  };
  const historyRef = useRef<EditorHistory>({
    past: [],
    future: [],
    lastSnapshot: copySnapshot(initialSnapshot),
    lastSerialized: serializeSnapshot(initialSnapshot),
    pendingBase: null,
    timer: null,
  });

  const selectedClip = clips.find((clip) => clip.id === selectedClipId) ?? null;
  const selectedAsset = selectedClip
    ? (assets.find((asset) => asset.id === selectedClip.assetId) ?? null)
    : null;
  const duration = useMemo(
    () => Math.max(settings.projectDuration || 0, getTimelineDuration(clips)),
    [clips, settings.projectDuration],
  );
  const rulerDuration = Math.max(duration, 25);
  const timelineWidth = LABEL_WIDTH + rulerDuration * PIXELS_PER_SECOND;
  const missingAssets = assets.filter(
    (asset) => asset.missing || !asset.file || !asset.url,
  );
  const missingUsedAssets = missingAssets.filter((asset) =>
    clips.some((clip) => clip.assetId === asset.id),
  );
  const webCodecsAvailable =
    typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
  const canUndo =
    historyRef.current.past.length > 0 ||
    Boolean(historyRef.current.pendingBase);
  const canRedo = historyRef.current.future.length > 0;
  void historyTick;
  // New visual tracks appear above older ones in the timeline and in the composite preview.
  const visualTrackOrder = useMemo(
    () =>
      new Map(
        tracks
          .filter((track) => track.type === "video")
          .map((track, index) => [track.id, index]),
      ),
    [tracks],
  );
  const orderedTracks = useMemo(
    () => [
      ...tracks
        .filter((track) => track.type === "video")
        .slice()
        .reverse(),
      ...tracks.filter((track) => track.type === "audio"),
    ],
    [tracks],
  );

  const resetHistory = (snapshot: EditorSnapshot) => {
    const clean = copySnapshot(snapshot);
    const history = historyRef.current;
    if (history.timer !== null) window.clearTimeout(history.timer);
    history.past = [];
    history.future = [];
    history.lastSnapshot = clean;
    history.lastSerialized = serializeSnapshot(clean);
    history.pendingBase = null;
    history.timer = null;
    setHistoryTick((tick) => tick + 1);
  };

  const commitPendingHistory = () => {
    const history = historyRef.current;
    if (history.timer !== null) window.clearTimeout(history.timer);
    history.timer = null;
    if (history.pendingBase) {
      history.past.push(history.pendingBase);
      if (history.past.length > HISTORY_LIMIT) history.past.shift();
      history.pendingBase = null;
      history.future = [];
    }
  };

  const applyHistorySnapshot = (snapshot: EditorSnapshot) => {
    const clean = copySnapshot(snapshot);
    const history = historyRef.current;
    history.lastSnapshot = clean;
    history.lastSerialized = serializeSnapshot(clean);
    history.pendingBase = null;
    if (history.timer !== null) window.clearTimeout(history.timer);
    history.timer = null;
    setProjectName(clean.projectName);
    setClips(clean.clips);
    setTracks(clean.tracks);
    setSettings(clean.settings);
    setSelectedClipId((current) =>
      clean.clips.some((clip) => clip.id === current) ? current : null,
    );
    setHistoryTick((tick) => tick + 1);
  };

  const undo = () => {
    commitPendingHistory();
    const history = historyRef.current;
    const target = history.past.pop();
    if (!target) {
      setHistoryTick((tick) => tick + 1);
      return;
    }
    history.future.push(copySnapshot(history.lastSnapshot));
    applyHistorySnapshot(target);
    setStatus("Undo applied.");
  };

  const redo = () => {
    commitPendingHistory();
    const history = historyRef.current;
    const target = history.future.pop();
    if (!target) {
      setHistoryTick((tick) => tick + 1);
      return;
    }
    history.past.push(copySnapshot(history.lastSnapshot));
    if (history.past.length > HISTORY_LIMIT) history.past.shift();
    applyHistorySnapshot(target);
    setStatus("Redo applied.");
  };

  const stepFrame = (direction: -1 | 1) => {
    const next = Math.max(
      0,
      Math.min(duration, playheadRef.current + direction / settings.fps),
    );
    playheadRef.current = next;
    setPlayhead(next);
    setPlayheadSnapped(false);
    setIsPlaying(false);
    if (isBuffering) {
      playbackRequestRef.current += 1;
      setIsBuffering(false);
      audiosRef.current.forEach((audio) => {
        audio.pause();
        audio.muted = true;
      });
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing = Boolean(
        target?.closest('input, textarea, select, [contenteditable="true"]'),
      );
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier && !event.altKey && !typing) {
        const key = event.key.toLowerCase();
        if (key === "z" && !event.shiftKey) {
          event.preventDefault();
          undo();
          return;
        }
        if (key === "u") {
          event.preventDefault();
          redo();
          return;
        }
      }
      if (typing || modifier || event.altKey) return;
      if (event.key === "<" || (event.shiftKey && event.key === ",")) {
        event.preventDefault();
        stepFrame(-1);
      } else if (event.key === ">" || (event.shiftKey && event.key === ".")) {
        event.preventDefault();
        stepFrame(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    if (!isPlaying) playheadRef.current = playhead;
  }, [playhead, isPlaying]);
  useEffect(() => {
    assetsRef.current = assets;
  }, [assets]);

  // Keep the most recent ten edit states. Continuous gestures and slider drags
  // are grouped into a single history entry after a short quiet period.
  useEffect(() => {
    const nextSnapshot: EditorSnapshot = copySnapshot({
      projectName,
      clips,
      tracks,
      settings,
    });
    const nextSerialized = serializeSnapshot(nextSnapshot);
    const history = historyRef.current;
    if (nextSerialized === history.lastSerialized) return;

    if (!history.pendingBase) {
      history.pendingBase = copySnapshot(history.lastSnapshot);
      setHistoryTick((tick) => tick + 1);
    }
    history.lastSnapshot = nextSnapshot;
    history.lastSerialized = nextSerialized;
    if (history.timer !== null) window.clearTimeout(history.timer);
    history.timer = window.setTimeout(() => {
      const current = historyRef.current;
      if (current.pendingBase) {
        current.past.push(current.pendingBase);
        if (current.past.length > HISTORY_LIMIT) current.past.shift();
        current.future = [];
        current.pendingBase = null;
      }
      current.timer = null;
      setHistoryTick((tick) => tick + 1);
    }, HISTORY_DEBOUNCE_MS);
  }, [projectName, clips, tracks, settings]);

  useEffect(
    () => () => {
      const history = historyRef.current;
      if (history.timer !== null) window.clearTimeout(history.timer);
    },
    [],
  );
  useEffect(() => {
    prefetchedUpcomingRef.current.clear();
  }, [clips, assets]);

  useEffect(() => {
    const knownAssetIds = new Set(assets.map((asset) => asset.id));
    for (const [id, video] of videosRef.current.entries()) {
      const asset = assets.find((item) => item.id === id);
      if (!knownAssetIds.has(id) || !asset?.url || video.src !== asset.url) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        videosRef.current.delete(id);
        pendingVideoSeekRef.current.delete(id);
        metadataWaitRef.current.delete(id);
        dataWaitRef.current.delete(id);
      }
    }
    for (const [id, image] of imagesRef.current.entries()) {
      const asset = assets.find((item) => item.id === id);
      if (!knownAssetIds.has(id) || !asset?.url || image.src !== asset.url)
        imagesRef.current.delete(id);
    }
    for (const [id, audio] of audiosRef.current.entries()) {
      const clip = clips.find((item) => item.id === id);
      const asset = assets.find((item) => item.id === clip?.assetId);
      if (!clip || !asset?.url || audio.src !== asset.url) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        audiosRef.current.delete(id);
        pendingAudioSeekRef.current.delete(id);
      }
    }
  }, [assets, clips]);

  useEffect(
    () => () => {
      videosRef.current.forEach((video) => {
        video.pause();
        video.removeAttribute("src");
        video.load();
      });
      audiosRef.current.forEach((audio) => {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      });
      assetsRef.current.forEach(revokeAssetUrl);
    },
    [],
  );

  const ensureVideoElement = useCallback(
    (asset: MediaAsset): HTMLVideoElement | null => {
      if (!asset.url || asset.kind !== "video") return null;
      const existing = videosRef.current.get(asset.id);
      if (existing && existing.src === asset.url) return existing;
      const video = document.createElement("video");
      video.src = asset.url;
      video.preload = "auto";
      video.muted = true;
      video.playsInline = true;
      video.load();
      videosRef.current.set(asset.id, video);
      return video;
    },
    [],
  );

  const ensureImageElement = useCallback(
    (asset: MediaAsset): HTMLImageElement | null => {
      if (!asset.url || asset.kind !== "image") return null;
      const existing = imagesRef.current.get(asset.id);
      if (existing && existing.src === asset.url) return existing;
      const image = new Image();
      image.src = asset.url;
      image.onload = () => setImageReadyTick((tick) => tick + 1);
      imagesRef.current.set(asset.id, image);
      return image;
    },
    [],
  );

  const ensureAudioElement = useCallback(
    (clip: TimelineClip, asset: MediaAsset): HTMLAudioElement | null => {
      if (!asset.url || asset.kind === "image") return null;
      const existing = audiosRef.current.get(clip.id);
      if (existing && existing.src === asset.url) return existing;
      const audio = new Audio(asset.url);
      audio.preload = "auto";
      audio.volume = 1;
      audiosRef.current.set(clip.id, audio);
      return audio;
    },
    [],
  );

  const prebufferPlayback = useCallback(
    async (time: number) => {
      const horizon = time + 2.25;
      const relevant = clips.filter(
        (clip) => clipEnd(clip) > time && clip.start <= horizon,
      );
      const assetById = new Map(assets.map((asset) => [asset.id, asset]));
      const videoTargets = new Map<
        string,
        {
          asset: MediaAsset;
          sourceTime: number;
          clipId: string;
          clipStart: number;
        }
      >();
      const audioTargets: Array<{
        clip: TimelineClip;
        asset: MediaAsset;
        sourceTime: number;
      }> = [];
      const imageTargets: HTMLImageElement[] = [];

      for (const clip of relevant) {
        const asset = assetById.get(clip.assetId);
        if (!asset?.url || asset.missing) continue;
        const sourceTime = clip.inPoint + Math.max(0, time - clip.start);
        if (clip.track === "video" && asset.kind === "video") {
          const current = videoTargets.get(asset.id);
          // Prefer the clip that is already active; it is the one playback must start with.
          if (!current || (clip.start <= time && current.clipStart > time))
            videoTargets.set(asset.id, {
              asset,
              sourceTime,
              clipId: clip.id,
              clipStart: clip.start,
            });
        } else if (clip.track === "video" && asset.kind === "image") {
          const image = ensureImageElement(asset);
          if (image) imageTargets.push(image);
        }
        if (
          asset.kind !== "image" &&
          (clip.track === "audio" ||
            (clip.track === "video" && clip.sourceAudioEnabled))
        ) {
          audioTargets.push({ clip, asset, sourceTime });
        }
      }

      const tasks: Array<Promise<void>> = [];
      for (const { asset, sourceTime, clipId } of videoTargets.values()) {
        const video = ensureVideoElement(asset);
        if (video) {
          prefetchedUpcomingRef.current.add(`video:${clipId}`);
          tasks.push(
            waitForPlaybackBuffer(
              video,
              Math.min(sourceTime, Math.max(0, asset.duration - 0.05)),
            ),
          );
        }
      }
      for (const { clip, asset, sourceTime } of audioTargets) {
        const audio = ensureAudioElement(clip, asset);
        if (audio) {
          prefetchedUpcomingRef.current.add(`audio:${clip.id}`);
          // Preload and seek audio without advancing it before its timeline start.
          audio.pause();
          audio.muted = true;
          const task = waitForPlaybackBuffer(
            audio,
            Math.min(sourceTime, Math.max(0, asset.duration - 0.05)),
          );
          tasks.push(
            clip.track === "audio" ? task : task.catch(() => undefined),
          );
        }
      }
      for (const image of imageTargets) {
        if (!image.complete)
          tasks.push(
            new Promise<void>((resolve, reject) => {
              image.addEventListener("load", () => resolve(), { once: true });
              image.addEventListener(
                "error",
                () => reject(new Error("An image could not be decoded.")),
                { once: true },
              );
            }),
          );
      }

      if (tasks.length === 0) {
        setBufferingProgress(1);
        return;
      }
      let completed = 0;
      setBufferingProgress(0);
      await Promise.all(
        tasks.map(async (task) => {
          await task;
          completed += 1;
          setBufferingProgress(completed / tasks.length);
          setStatus(
            `Buffering media before playback… ${completed}/${tasks.length} (${Math.round((completed / tasks.length) * 100)}%)`,
          );
        }),
      );
    },
    [assets, clips, ensureAudioElement, ensureImageElement, ensureVideoElement],
  );

  const prebufferUpcoming = useCallback(
    async (time: number) => {
      const horizon = time + 3;
      const activeAssetIds = new Set(
        clips
          .filter(
            (clip) =>
              clip.track === "video" &&
              clip.start <= time &&
              clipEnd(clip) > time,
          )
          .map((clip) => clip.assetId),
      );
      const upcoming = clips.filter(
        (clip) => clip.start > time && clip.start <= horizon,
      );
      const assetById = new Map(assets.map((asset) => [asset.id, asset]));
      const tasks: Promise<void>[] = [];
      const preparedVideos = new Set<string>();
      for (const clip of upcoming) {
        const asset = assetById.get(clip.assetId);
        if (!asset?.url || asset.missing) continue;
        if (
          clip.track === "video" &&
          asset.kind === "video" &&
          !activeAssetIds.has(asset.id) &&
          !preparedVideos.has(asset.id)
        ) {
          preparedVideos.add(asset.id);
          const key = `video:${clip.id}`;
          if (!prefetchedUpcomingRef.current.has(key)) {
            prefetchedUpcomingRef.current.add(key);
            const video = ensureVideoElement(asset);
            if (video)
              tasks.push(
                waitForPlaybackBuffer(
                  video,
                  Math.min(clip.inPoint, Math.max(0, asset.duration - 0.05)),
                ).catch(() => {
                  prefetchedUpcomingRef.current.delete(key);
                }),
              );
          }
        }
        if (
          asset.kind !== "image" &&
          (clip.track === "audio" ||
            (clip.track === "video" && clip.sourceAudioEnabled))
        ) {
          const key = `audio:${clip.id}`;
          if (!prefetchedUpcomingRef.current.has(key)) {
            prefetchedUpcomingRef.current.add(key);
            const audio = ensureAudioElement(clip, asset);
            if (audio) {
              // Keep upcoming audio paused at its in-point; starting it early would
              // consume source time before the clip reaches the playhead.
              audio.pause();
              audio.muted = true;
              tasks.push(
                waitForPlaybackBuffer(
                  audio,
                  Math.min(clip.inPoint, Math.max(0, asset.duration - 0.05)),
                ).catch(() => {
                  prefetchedUpcomingRef.current.delete(key);
                }),
              );
            }
          }
        }
        if (clip.track === "video" && asset.kind === "image") {
          const image = ensureImageElement(asset);
          if (image && !image.complete)
            tasks.push(
              new Promise<void>((resolve) =>
                image.addEventListener("load", () => resolve(), { once: true }),
              ),
            );
        }
      }
      await Promise.all(tasks);
    },
    [assets, clips, ensureAudioElement, ensureImageElement, ensureVideoElement],
  );

  const drawPreview = useCallback(
    (time: number, playing: boolean) => {
      const canvas = previewRef.current;
      if (!canvas) return;
      if (canvas.width !== settings.width) canvas.width = settings.width;
      if (canvas.height !== settings.height) canvas.height = settings.height;
      const context = canvas.getContext("2d");
      if (!context) return;

      context.fillStyle = settings.background;
      context.fillRect(0, 0, settings.width, settings.height);
      const active = clips
        .filter(
          (clip) =>
            clip.track === "video" &&
            time >= clip.start &&
            time < clipEnd(clip),
        )
        .sort(
          (a, b) =>
            (visualTrackOrder.get(a.trackId) ?? 0) -
            (visualTrackOrder.get(b.trackId) ?? 0),
        );
      const activeIds = new Set(
        active
          .filter((clip) => clip.kind !== "text")
          .map((clip) => clip.assetId),
      );

      // Only manage decoder elements that have actually been requested for clips.
      // Imported-but-unused media stays in the bin and does not consume decoder or buffer resources.
      for (const [assetId, video] of videosRef.current.entries()) {
        if (!activeIds.has(assetId)) video.pause();
      }

      for (const clip of active) {
        if (clip.kind === "text") {
          drawTextClip(context, clip, time, settings);
          continue;
        }
        const asset = assets.find((item) => item.id === clip.assetId);
        if (!asset) continue;
        if (asset.kind === "image") {
          const image = ensureImageElement(asset);
          if (!image || !image.complete || image.naturalWidth <= 0) continue;
          const rotation = getAnimatedValue(clip, "rotation", time);
          const scale = getAnimatedValue(clip, "scale", time);
          const positionX = getAnimatedValue(clip, "positionX", time);
          const positionY = getAnimatedValue(clip, "positionY", time);
          const opacity = getAnimatedValue(clip, "opacity", time);
          const box = fitDimensions(
            image.naturalWidth,
            image.naturalHeight,
            settings.width,
            settings.height,
            rotation,
            scale,
          );
          context.save();
          context.globalAlpha = Math.max(
            0,
            Math.min(1, getFadeAmount(clip, time) * opacity),
          );
          context.translate(
            settings.width / 2 + positionX,
            settings.height / 2 + positionY,
          );
          context.rotate((rotation * Math.PI) / 180);
          context.drawImage(
            image,
            -box.width / 2,
            -box.height / 2,
            box.width,
            box.height,
          );
          context.restore();
        } else if (asset.kind === "video") {
          const video = ensureVideoElement(asset);
          if (!video) continue;
          const desiredTime = clip.inPoint + (time - clip.start);
          const seekThreshold = playing ? 0.85 : 0.04;
          if (
            video.readyState >= HTMLMediaElement.HAVE_METADATA &&
            !pendingVideoSeekRef.current.has(asset.id) &&
            Math.abs(video.currentTime - desiredTime) > seekThreshold
          ) {
            pendingVideoSeekRef.current.add(asset.id);
            const onSeeked = () => {
              pendingVideoSeekRef.current.delete(asset.id);
              if (!playing)
                window.requestAnimationFrame(() =>
                  drawPreview(playheadRef.current, false),
                );
            };
            video.addEventListener("seeked", onSeeked, { once: true });
            try {
              video.currentTime = Math.max(0, desiredTime);
            } catch {
              pendingVideoSeekRef.current.delete(asset.id);
              video.removeEventListener("seeked", onSeeked);
            }
          }
          if (
            video.readyState < HTMLMediaElement.HAVE_METADATA &&
            !metadataWaitRef.current.has(asset.id)
          ) {
            metadataWaitRef.current.add(asset.id);
            video.addEventListener(
              "loadedmetadata",
              () => {
                metadataWaitRef.current.delete(asset.id);
                window.requestAnimationFrame(() =>
                  drawPreview(playheadRef.current, false),
                );
              },
              { once: true },
            );
          }
          if (
            video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA &&
            !dataWaitRef.current.has(asset.id)
          ) {
            dataWaitRef.current.add(asset.id);
            video.addEventListener(
              "loadeddata",
              () => {
                dataWaitRef.current.delete(asset.id);
                window.requestAnimationFrame(() =>
                  drawPreview(playheadRef.current, playing),
                );
              },
              { once: true },
            );
          }
          if (
            playing &&
            video.paused &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
          )
            void video.play().catch(() => undefined);
          if (!playing) video.pause();
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            const rotation = getAnimatedValue(clip, "rotation", time);
            const scale = getAnimatedValue(clip, "scale", time);
            const positionX = getAnimatedValue(clip, "positionX", time);
            const positionY = getAnimatedValue(clip, "positionY", time);
            const opacity = getAnimatedValue(clip, "opacity", time);
            const box = fitDimensions(
              video.videoWidth,
              video.videoHeight,
              settings.width,
              settings.height,
              rotation,
              scale,
            );
            context.save();
            context.globalAlpha = Math.max(
              0,
              Math.min(1, getFadeAmount(clip, time) * opacity),
            );
            context.translate(
              settings.width / 2 + positionX,
              settings.height / 2 + positionY,
            );
            context.rotate((rotation * Math.PI) / 180);
            context.drawImage(
              video,
              -box.width / 2,
              -box.height / 2,
              box.width,
              box.height,
            );
            context.restore();
          }
        }
      }

      const activeAudio = new Set<string>();
      for (const clip of clips) {
        const shouldPlay =
          clip.track === "audio" ||
          (clip.track === "video" && clip.sourceAudioEnabled);
        if (!shouldPlay) continue;
        const asset = assets.find((item) => item.id === clip.assetId);
        if (!asset || asset.kind === "image") continue;
        const audio = ensureAudioElement(clip, asset);
        if (!audio) continue;
        const isActive = time >= clip.start && time < clipEnd(clip);
        if (playing && isActive) {
          activeAudio.add(clip.id);
          audio.muted = false;
          const desiredTime = clip.inPoint + (time - clip.start);
          if (
            !pendingAudioSeekRef.current.has(clip.id) &&
            Math.abs(audio.currentTime - desiredTime) > 0.55
          ) {
            pendingAudioSeekRef.current.add(clip.id);
            const onSeeked = () => pendingAudioSeekRef.current.delete(clip.id);
            audio.addEventListener("seeked", onSeeked, { once: true });
            try {
              audio.currentTime = desiredTime;
            } catch {
              pendingAudioSeekRef.current.delete(clip.id);
              audio.removeEventListener("seeked", onSeeked);
            }
          }
          audio.volume = Math.max(
            0,
            Math.min(
              1,
              getAnimatedValue(clip, "volume", time) *
                getFadeAmount(clip, time),
            ),
          );
          if (audio.paused) void audio.play().catch(() => undefined);
        } else {
          // Upcoming audio has already been decoded and positioned by the buffer;
          // keep it paused so it starts at the correct timeline position.
          audio.pause();
          audio.muted = true;
        }
      }
      for (const [id, audio] of audiosRef.current.entries())
        if (!activeAudio.has(id)) audio.pause();
    },
    [
      assets,
      clips,
      ensureAudioElement,
      ensureImageElement,
      ensureVideoElement,
      settings,
      visualTrackOrder,
    ],
  );

  useEffect(() => {
    if (!isPlaying) drawPreview(playhead, false);
  }, [drawPreview, playhead, isPlaying, imageReadyTick]);

  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    let previous = performance.now();
    let lastPreviewDraw = 0;
    let lastUiUpdate = 0;
    let lastPrefetch = 0;
    const tick = (now: number) => {
      const delta = Math.min(0.1, Math.max(0, (now - previous) / 1000));
      previous = now;
      const next = playheadRef.current + delta;
      if (next >= duration) {
        playheadRef.current = duration;
        setPlayhead(duration);
        setIsPlaying(false);
        drawPreview(duration, false);
        return;
      }
      playheadRef.current = next;
      // Draw the canvas at 30 FPS independently of React. Updating React on every
      // requestAnimationFrame caused the entire editor and timeline to re-render.
      if (now - lastPreviewDraw >= 1000 / 30) {
        drawPreview(next, true);
        lastPreviewDraw = now;
      }
      // The visible timecode only needs a 10 Hz refresh; playback itself stays smooth.
      if (now - lastUiUpdate >= 100) {
        setPlayhead(next);
        lastUiUpdate = now;
      }
      // Warm clips that are about to enter the composition without touching active media.
      if (now - lastPrefetch >= 900 && !prefetchingRef.current) {
        lastPrefetch = now;
        prefetchingRef.current = true;
        void prebufferUpcoming(next)
          .catch(() => undefined)
          .finally(() => {
            prefetchingRef.current = false;
          });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, duration, drawPreview, prebufferUpcoming]);

  const updateClip = (clipId: string, patch: Partial<TimelineClip>) => {
    setClips((current) =>
      current.map((clip) =>
        clip.id === clipId ? { ...clip, ...patch } : clip,
      ),
    );
  };

  const keyframeLocalTime = (clip: TimelineClip) =>
    Math.max(0, Math.min(clipDuration(clip), playheadRef.current - clip.start));
  const playheadInsideSelectedClip = Boolean(
    selectedClip &&
    playheadRef.current >= selectedClip.start - 0.0001 &&
    playheadRef.current <= clipEnd(selectedClip) + 0.0001,
  );

  const updateAnimatedProperty = (
    clipId: string,
    property: AnimatedProperty,
    value: number,
  ) => {
    const target = clips.find((clip) => clip.id === clipId);
    if (!target || !Number.isFinite(value)) return;
    const alreadyAnimated = (target.keyframes?.[property]?.length ?? 0) > 0;
    if (autoKeyEnabled || alreadyAnimated) {
      if (
        playheadRef.current < target.start - 0.0001 ||
        playheadRef.current > clipEnd(target) + 0.0001
      ) {
        setStatus(
          "Move the playhead inside the selected clip to create or edit a keyframe.",
        );
        return;
      }
      const time = keyframeLocalTime(target);
      setClips((current) =>
        current.map((clip) =>
          clip.id === clipId
            ? {
                ...clip,
                keyframes: {
                  ...(clip.keyframes ?? {}),
                  [property]: upsertKeyframe(
                    clip.keyframes?.[property],
                    time,
                    value,
                    settings.fps,
                  ),
                },
              }
            : clip,
        ),
      );
    } else {
      updateClip(clipId, { [property]: value } as Partial<TimelineClip>);
    }
  };

  const addOrUpdateKeyframe = (
    clip: TimelineClip,
    property: AnimatedProperty,
  ) => {
    if (
      playheadRef.current < clip.start - 0.0001 ||
      playheadRef.current > clipEnd(clip) + 0.0001
    ) {
      setStatus(
        "Move the playhead inside the selected clip before adding a keyframe.",
      );
      return;
    }
    const time = keyframeLocalTime(clip);
    const value = getAnimatedValue(clip, property, playheadRef.current);
    setClips((current) =>
      current.map((item) =>
        item.id === clip.id
          ? {
              ...item,
              keyframes: {
                ...(item.keyframes ?? {}),
                [property]: upsertKeyframe(
                  item.keyframes?.[property],
                  time,
                  value,
                  settings.fps,
                ),
              },
            }
          : item,
      ),
    );
    setStatus(
      `Keyframe added for ${property} at ${formatTime(playheadRef.current)}.`,
    );
  };

  const removeKeyframeAtPlayhead = (
    clip: TimelineClip,
    property: AnimatedProperty,
  ) => {
    const time = keyframeLocalTime(clip);
    const remaining = (clip.keyframes?.[property] ?? []).filter(
      (frame) => Math.abs(frame.time - time) > 0.5 / settings.fps,
    );
    const nextKeyframes = { ...(clip.keyframes ?? {}) };
    if (remaining.length) nextKeyframes[property] = remaining;
    else delete nextKeyframes[property];
    setClips((current) =>
      current.map((item) =>
        item.id === clip.id ? { ...item, keyframes: nextKeyframes } : item,
      ),
    );
    setStatus(`Keyframe removed for ${property}.`);
  };

  const keyframeControl = (clip: TimelineClip, property: AnimatedProperty) => {
    const localTime = keyframeLocalTime(clip);
    const frames = clip.keyframes?.[property] ?? [];
    const active = hasKeyframeAtTime(frames, localTime, settings.fps);
    return {
      count: frames.length,
      active,
      disabled: !playheadInsideSelectedClip,
      onAdd: () => addOrUpdateKeyframe(clip, property),
      onRemove: () => removeKeyframeAtPlayhead(clip, property),
    };
  };

  const trackForType = (type: TrackType, preferredId?: string) => {
    const preferred = preferredId
      ? tracks.find((track) => track.id === preferredId && track.type === type)
      : undefined;
    return (
      preferred ??
      tracks.find((track) => track.type === type) ??
      DEFAULT_TRACKS.find((track) => track.type === type)!
    );
  };

  const startOfTrack = (trackId: string) =>
    clips
      .filter((clip) => clip.trackId === trackId)
      .reduce((max, clip) => Math.max(max, clipEnd(clip)), 0);

  const addTrack = (type: TrackType) => {
    const track = makeTrack(type, tracks);
    setTracks((current) => [...current, track]);
    setStatus(`${track.name} added. You can add as many tracks as you need.`);
  };

  const addMediaFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    setBusy(true);
    setExportMessage("");
    setStatus(
      `Importing ${files.length} media file${files.length === 1 ? "" : "s"} into the media library…`,
    );
    const addedAssets: MediaAsset[] = [];

    for (const file of files) {
      try {
        const asset = await createMediaAsset(file, makeId());
        addedAssets.push(asset);
      } catch (error) {
        setStatus(
          error instanceof Error
            ? error.message
            : `Could not load ${file.name}.`,
        );
      }
    }

    setAssets((current) => [...current, ...addedAssets]);
    if (addedAssets.length) {
      setSelectedClipId(null);
      setStatus(
        `Imported ${addedAssets.length} file${addedAssets.length === 1 ? "" : "s"} to the media library. Drag media onto a track or use its + button to add it.`,
      );
    }
    setBusy(false);
  };

  const relinkAsset = async (assetId: string, file: File) => {
    const original = assets.find((asset) => asset.id === assetId);
    if (!original) return;
    try {
      if (inferAssetKind(file) !== original.kind) {
        setStatus(
          `Choose a ${original.kind} file to relink “${original.name}”.`,
        );
        return;
      }
    } catch {
      setStatus(`Choose a ${original.kind} file to relink “${original.name}”.`);
      return;
    }
    setBusy(true);
    setExportMessage("");
    try {
      const replacement = await createMediaAsset(file, assetId);
      setAssets((current) =>
        current.map((asset) => {
          if (asset.id !== assetId) return asset;
          revokeAssetUrl(asset);
          return replacement;
        }),
      );
      setStatus(`Relinked ${original.name}.`);
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : "Could not relink that file.",
      );
    } finally {
      setBusy(false);
    }
  };

  const relinkMultiple = async (fileList: FileList | null) => {
    if (!fileList?.length) return;
    const candidates = Array.from(fileList);
    const remaining = [...candidates];
    const tasks = missingAssets
      .map((asset) => {
        const match = (file: File) => {
          try {
            return inferAssetKind(file) === asset.kind;
          } catch {
            return false;
          }
        };
        let index = remaining.findIndex(
          (file) =>
            file.name === asset.name && file.size === asset.size && match(file),
        );
        if (index < 0) {
          const sameName = remaining
            .map((file, i) => ({ file, i }))
            .filter(({ file }) => file.name === asset.name && match(file));
          if (sameName.length === 1) index = sameName[0].i;
        }
        if (index < 0) return null;
        return { asset, file: remaining.splice(index, 1)[0] };
      })
      .filter((item): item is { asset: MediaAsset; file: File } =>
        Boolean(item),
      );
    for (const task of tasks) await relinkAsset(task.asset.id, task.file);
    if (tasks.length === 0)
      setStatus(
        "No matching files were found. Relink each missing item individually.",
      );
  };

  const saveProject = () => {
    const project: ProjectFile = {
      app: "Cutline",
      schemaVersion: 6,
      projectName,
      savedAt: new Date().toISOString(),
      settings: { ...settings, projectDuration: duration },
      tracks,
      assets: assets.map(
        ({ file: _file, url: _url, missing: _missing, ...metadata }) =>
          metadata,
      ),
      clips,
    };
    const blob = new Blob([JSON.stringify(project, null, 2)], {
      type: "application/json",
    });
    const safeName =
      projectName
        .trim()
        .replace(/[^a-z0-9-_]+/gi, "-")
        .replace(/^-|-$/g, "") || "cutline-project";
    saveBlob(blob, `${safeName}.cutline.json`);
    setStatus(
      "Project file saved. Keep the original media files alongside it.",
    );
  };

  const openProject = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text()) as Partial<ProjectFile> & {
        schemaVersion?: number;
        clips?: Array<
          Partial<TimelineClip> &
            Pick<
              TimelineClip,
              | "id"
              | "assetId"
              | "track"
              | "trackId"
              | "start"
              | "inPoint"
              | "outPoint"
            >
        >;
        assets?: Array<Omit<MediaAsset, "file" | "url" | "missing">>;
      };
      if (
        parsed.app !== "Cutline" ||
        parsed.schemaVersion !== 6 ||
        !Array.isArray(parsed.tracks) ||
        !Array.isArray(parsed.assets) ||
        !Array.isArray(parsed.clips)
      ) {
        throw new Error("That file is not a supported Cutline project.");
      }
      setIsPlaying(false);
      const restoredTracks: TimelineTrack[] = parsed.tracks.filter(
        (track): track is TimelineTrack =>
          Boolean(
            track &&
            track.id &&
            track.name &&
            (track.type === "video" || track.type === "audio"),
          ),
      );
      if (
        !restoredTracks.some((track) => track.type === "video") ||
        !restoredTracks.some((track) => track.type === "audio")
      ) {
        throw new Error(
          "The project must contain at least one visual track and one audio track.",
        );
      }
      const available = [...assets];
      const restoredAssets: MediaAsset[] = parsed.assets.map((metadata) => {
        const matchIndex = available.findIndex(
          (asset) =>
            asset.name === metadata.name &&
            asset.size === metadata.size &&
            asset.kind === metadata.kind,
        );
        if (matchIndex >= 0) {
          const [match] = available.splice(matchIndex, 1);
          return { ...match, id: metadata.id };
        }
        const nameMatches = available
          .map((asset, index) => ({ asset, index }))
          .filter(
            ({ asset }) =>
              asset.name === metadata.name && asset.kind === metadata.kind,
          );
        if (nameMatches.length === 1) {
          const [match] = available.splice(nameMatches[0].index, 1);
          return { ...match, id: metadata.id };
        }
        return { ...metadata, file: null, url: null, missing: true };
      });
      const normalizedClips: TimelineClip[] = parsed.clips.map((clip) => {
        const lane = restoredTracks.find(
          (track) => track.id === clip.trackId && track.type === clip.track,
        );
        if (!lane)
          throw new Error(
            `The project references a missing track for clip ${clip.id}.`,
          );
        return {
          id: clip.id,
          assetId: clip.assetId,
          track: clip.track,
          trackId: lane.id,
          start: Math.max(0, clip.start),
          inPoint: Math.max(0, clip.inPoint),
          outPoint: Math.max(clip.inPoint + 0.05, clip.outPoint),
          volume: clip.volume ?? 1,
          opacity: clip.opacity ?? 1,
          keyframes: clip.keyframes ?? {},
          fadeIn: clip.fadeIn ?? 0,
          fadeOut: clip.fadeOut ?? 0,
          rotation: clip.rotation ?? 0,
          scale: clip.scale ?? 100,
          positionX: clip.positionX ?? 0,
          positionY: clip.positionY ?? 0,
          sourceAudioEnabled: clip.sourceAudioEnabled ?? false,
          ...(clip.kind === "text"
            ? {
                kind: "text" as const,
                textContent: clip.textContent ?? "Your text here",
                textFontFamily:
                  clip.textFontFamily ?? "Segoe Print, Comic Sans MS, cursive",
                textFontSize: clip.textFontSize ?? 96,
                textFontWeight: clip.textFontWeight ?? 500,
                textColor: clip.textColor ?? "#ffffff",
                textAlign: clip.textAlign ?? "center",
                textAnimation: clip.textAnimation ?? "write-on",
                textAnimationDuration: clip.textAnimationDuration ?? 2,
              }
            : {}),
        };
      });
      assets.forEach((asset) => {
        if (!restoredAssets.some((restored) => restored.url === asset.url))
          revokeAssetUrl(asset);
      });
      setTracks(restoredTracks);
      setAssets(restoredAssets);
      setClips(normalizedClips);
      const restoredSettings = {
        ...DEFAULT_SETTINGS,
        ...parsed.settings,
        projectDuration: Math.max(
          parsed.settings?.projectDuration ?? DEFAULT_SETTINGS.projectDuration,
          getTimelineDuration(normalizedClips),
        ),
      };
      setSettings(restoredSettings);
      setProjectName(parsed.projectName || "Imported project");
      setSelectedClipId(normalizedClips[0]?.id ?? null);
      resetHistory({
        projectName: parsed.projectName || "Imported project",
        clips: normalizedClips,
        tracks: restoredTracks,
        settings: restoredSettings,
      });
      setPlayhead(0);
      const notFound = restoredAssets.filter((asset) => asset.missing).length;
      setStatus(
        notFound
          ? `${notFound} media file${notFound === 1 ? "" : "s"} need relinking.`
          : "Project opened successfully.",
      );
    } catch (error) {
      setStatus(
        error instanceof Error
          ? error.message
          : "Could not open this project file.",
      );
    }
  };

  const splitSelectedClip = () => {
    if (!selectedClip) return;
    const end = clipEnd(selectedClip);
    if (playhead <= selectedClip.start + 0.05 || playhead >= end - 0.05) {
      setStatus("Move the playhead inside the selected clip to split it.");
      return;
    }
    const sourceCut = selectedClip.inPoint + (playhead - selectedClip.start);
    const splitLocalTime = playhead - selectedClip.start;
    const leftKeyframes: TimelineClip["keyframes"] = {};
    const rightKeyframes: TimelineClip["keyframes"] = {};
    const animatedProperties: AnimatedProperty[] = [
      "volume",
      "opacity",
      "scale",
      "rotation",
      "positionX",
      "positionY",
    ];
    for (const property of animatedProperties) {
      const frames = selectedClip.keyframes?.[property];
      if (!frames?.length) continue;
      const splitValue = getAnimatedValue(selectedClip, property, playhead);
      const leftFrames = frames
        .filter((frame) => frame.time <= splitLocalTime + 0.0001)
        .map((frame) => ({ ...frame }));
      if (!hasKeyframeAtTime(leftFrames, splitLocalTime, settings.fps))
        leftFrames.push({ time: splitLocalTime, value: splitValue });
      const rightFrames = frames
        .filter((frame) => frame.time > splitLocalTime + 0.0001)
        .map((frame) => ({
          time: Math.max(0, frame.time - splitLocalTime),
          value: frame.value,
        }));
      if (!rightFrames.some((frame) => frame.time <= 0.0001))
        rightFrames.unshift({ time: 0, value: splitValue });
      leftKeyframes[property] = leftFrames.sort((a, b) => a.time - b.time);
      rightKeyframes[property] = rightFrames.sort((a, b) => a.time - b.time);
    }
    const left: TimelineClip = {
      ...selectedClip,
      outPoint: sourceCut,
      fadeOut: 0,
      keyframes: leftKeyframes,
    };
    const right: TimelineClip = {
      ...selectedClip,
      id: makeId(),
      start: playhead,
      inPoint: sourceCut,
      fadeIn: 0,
      keyframes: rightKeyframes,
    };
    setClips((current) =>
      current.flatMap((clip) =>
        clip.id === selectedClip.id ? [left, right] : [clip],
      ),
    );
    setSelectedClipId(right.id);
    setStatus("Clip split at the playhead.");
  };

  const detachAudio = () => {
    if (
      !selectedClip ||
      selectedClip.track !== "video" ||
      selectedAsset?.kind !== "video"
    )
      return;
    if (!selectedClip.sourceAudioEnabled) {
      setStatus("The clip audio is already separated.");
      return;
    }
    const audioTrack = trackForType("audio");
    const audioClip: TimelineClip = {
      ...selectedClip,
      id: makeId(),
      track: "audio",
      trackId: audioTrack.id,
      sourceAudioEnabled: true,
    };
    updateClip(selectedClip.id, { sourceAudioEnabled: false });
    setClips((current) => [...current, audioClip]);
    setSelectedClipId(audioClip.id);
    setStatus("Audio separated onto an audio track.");
  };

  const deleteSelectedClip = () => {
    if (!selectedClip) return;
    setClips((current) =>
      current.filter((clip) => clip.id !== selectedClip.id),
    );
    setSelectedClipId(null);
    setIsPlaying(false);
    setStatus("Clip removed from the timeline.");
  };

  const exportProject = async () => {
    if (!clips.length) {
      setStatus("Add clips to the timeline before exporting.");
      return;
    }
    if (missingUsedAssets.length) {
      setStatus("Relink all missing timeline media before exporting.");
      return;
    }
    if (!webCodecsAvailable) {
      setStatus(
        "This browser does not expose WebCodecs. Try the latest Chrome or Edge on desktop.",
      );
      return;
    }
    setBusy(true);
    setIsPlaying(false);
    setExportProgress(0);
    setExportMessage("Starting export…");
    try {
      await exportTimeline({
        projectName,
        assets,
        clips,
        tracks,
        settings,
        onProgress: (progress, message) => {
          setExportProgress(progress);
          setExportMessage(message);
        },
      });
      setStatus("Export complete.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Export failed.";
      setStatus(message);
      setExportMessage(message);
    } finally {
      setBusy(false);
    }
  };

  const changeNumber = (
    field:
      | "start"
      | "inPoint"
      | "outPoint"
      | "fadeIn"
      | "fadeOut"
      | "volume"
      | "opacity"
      | "rotation"
      | "scale"
      | "positionX"
      | "positionY",
    value: number,
  ) => {
    if (!selectedClip || Number.isNaN(value)) return;
    const safeDuration = clipDuration(selectedClip);
    const assetDuration =
      assets.find((asset) => asset.id === selectedClip.assetId)?.duration ??
      value;
    if (field === "start")
      updateClip(selectedClip.id, { start: Math.max(0, value) });
    if (field === "inPoint")
      updateClip(selectedClip.id, {
        inPoint: Math.max(0, Math.min(value, selectedClip.outPoint - 0.05)),
      });
    if (field === "outPoint")
      updateClip(selectedClip.id, {
        outPoint: Math.max(
          selectedClip.inPoint + 0.05,
          Math.min(value, assetDuration),
        ),
      });
    if (field === "fadeIn")
      updateClip(selectedClip.id, {
        fadeIn: Math.max(0, Math.min(value, safeDuration)),
      });
    if (field === "fadeOut")
      updateClip(selectedClip.id, {
        fadeOut: Math.max(0, Math.min(value, safeDuration)),
      });
    if (field === "volume")
      updateAnimatedProperty(
        selectedClip.id,
        "volume",
        Math.max(0, Math.min(value, 1)),
      );
    if (field === "opacity")
      updateAnimatedProperty(
        selectedClip.id,
        "opacity",
        Math.max(0, Math.min(value, 1)),
      );
    if (field === "rotation")
      updateAnimatedProperty(selectedClip.id, "rotation", value);
    if (field === "scale")
      updateAnimatedProperty(
        selectedClip.id,
        "scale",
        Math.max(5, Math.min(value, 800)),
      );
    if (field === "positionX")
      updateAnimatedProperty(selectedClip.id, "positionX", value);
    if (field === "positionY")
      updateAnimatedProperty(selectedClip.id, "positionY", value);
  };

  const onPlayPause = async () => {
    if (isPlaying || isBuffering) {
      playbackRequestRef.current += 1;
      setIsPlaying(false);
      setIsBuffering(false);
      setPlayhead(playheadRef.current);
      videosRef.current.forEach((video) => video.pause());
      audiosRef.current.forEach((audio) => audio.pause());
      setStatus("Playback paused.");
      return;
    }
    const requestId = ++playbackRequestRef.current;
    const startAt = duration > 0 && playhead >= duration ? 0 : playhead;
    setIsBuffering(true);
    setBufferingProgress(0);
    setStatus("Buffering the clips near the playhead…");
    try {
      await prebufferPlayback(startAt);
      if (requestId !== playbackRequestRef.current) return;
      // Buffering may take a moment. Rewind active/near-future audio sources to
      // the exact timeline position before making them audible.
      for (const clip of clips) {
        const shouldPlay =
          clip.track === "audio" ||
          (clip.track === "video" && clip.sourceAudioEnabled);
        if (!shouldPlay || clipEnd(clip) <= startAt || clip.start > startAt + 3)
          continue;
        const asset = assets.find((item) => item.id === clip.assetId);
        if (!asset || asset.kind === "image") continue;
        const audio = ensureAudioElement(clip, asset);
        if (!audio) continue;
        audio.currentTime = clip.inPoint + Math.max(0, startAt - clip.start);
        const activeAtStart = startAt >= clip.start && startAt < clipEnd(clip);
        audio.muted = !activeAtStart;
        audio.volume = Math.max(
          0,
          Math.min(
            1,
            getAnimatedValue(clip, "volume", startAt) *
              getFadeAmount(clip, startAt),
          ),
        );
        if (activeAtStart && audio.paused)
          void audio.play().catch(() => undefined);
      }
      playheadRef.current = startAt;
      setPlayhead(startAt);
      drawPreview(startAt, true);
      setIsBuffering(false);
      setIsPlaying(true);
      setStatus("Playback running.");
    } catch (error) {
      if (requestId !== playbackRequestRef.current) return;
      setIsBuffering(false);
      setIsPlaying(false);
      videosRef.current.forEach((video) => video.pause());
      audiosRef.current.forEach((audio) => {
        audio.pause();
        audio.muted = true;
      });
      setStatus(
        error instanceof Error
          ? error.message
          : "Could not buffer the media for playback.",
      );
    }
  };

  const seekPlayhead = (rawTime: number, snapEnabled = false) => {
    const bounded = Math.max(0, Math.min(rulerDuration, rawTime));
    const snapped = snapEnabled
      ? snapPlayheadTime(bounded, clips)
      : { time: bounded, snapped: false };
    playheadRef.current = snapped.time;
    setPlayhead(snapped.time);
    setPlayheadSnapped(snapped.snapped);
    setIsPlaying(false);
    if (isBuffering) {
      playbackRequestRef.current += 1;
      setIsBuffering(false);
      audiosRef.current.forEach((audio) => {
        audio.pause();
        audio.muted = true;
      });
      setStatus("Buffering cancelled while scrubbing.");
    }
  };

  const setTimeFromClientX = (clientX: number, snapEnabled = false) => {
    const content = timelineContentRef.current;
    if (!content) return;
    const rect = content.getBoundingClientRect();
    const x = clientX - rect.left;
    const next = (x - LABEL_WIDTH) / PIXELS_PER_SECOND;
    seekPlayhead(next, snapEnabled);
  };

  const onTimelinePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest(".timeline-block")) return;
    scrubRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    setTimeFromClientX(event.clientX, event.ctrlKey || event.metaKey);
  };
  const onTimelinePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubRef.current)
      setTimeFromClientX(event.clientX, event.ctrlKey || event.metaKey);
  };
  const onTimelinePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    scrubRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const moveTimelineClip = (clipId: string, start: number, trackId: string) => {
    const clip = clips.find((item) => item.id === clipId);
    const targetTrack = tracks.find((track) => track.id === trackId);
    if (!clip || !targetTrack || targetTrack.type !== clip.track) return;
    updateClip(clipId, { start: Math.max(0, start), trackId });
  };

  const addTextLayer = () => {
    const lane =
      tracks.filter((track) => track.type === "video").at(-1) ??
      trackForType("video");
    const clip = createTextClip(lane.id, playheadRef.current);
    setClips((current) => [...current, clip]);
    setSelectedClipId(clip.id);
    setIsPlaying(false);
    setStatus(
      "Added a text layer. Edit its wording, font and write-on animation in Properties.",
    );
  };

  const onTimelineDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    const assetId = event.dataTransfer.getData("application/x-cutline-asset");
    if (!assetId) return;
    event.preventDefault();
    const asset = assets.find((item) => item.id === assetId);
    if (!asset || asset.missing) return;
    const type: TrackType = asset.kind === "audio" ? "audio" : "video";
    const laneElement = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-track-id]",
    );
    const lane = laneElement
      ? tracks.find((track) => track.id === laneElement.dataset.trackId)
      : trackForType(type);
    if (!lane || lane.type !== type) {
      setStatus(`Drop ${asset.kind} media onto a ${type} track.`);
      return;
    }
    const content = timelineContentRef.current;
    if (!content) return;
    const rect = content.getBoundingClientRect();
    const start = Math.max(
      0,
      (event.clientX - rect.left - LABEL_WIDTH) / PIXELS_PER_SECOND,
    );
    const unsnappedClip = createClip(asset, type, lane.id, start);
    const snap =
      event.ctrlKey || event.metaKey
        ? snapClipStart(start, unsnappedClip, clips)
        : { start, snapped: false };
    const clip = { ...unsnappedClip, start: snap.start };
    setClips((current) => [...current, clip]);
    setSelectedClipId(clip.id);
    setStatus(
      `Added ${asset.name} to ${lane.name}${snap.snapped ? " · snapped to a nearby clip edge" : ""}.`,
    );
  };

  const previewSelectedClip = selectedClip
    ? {
        ...selectedClip,
        volume: getAnimatedValue(selectedClip, "volume", playhead),
        opacity: getAnimatedValue(selectedClip, "opacity", playhead),
        rotation: getAnimatedValue(selectedClip, "rotation", playhead),
        scale: getAnimatedValue(selectedClip, "scale", playhead),
        positionX: getAnimatedValue(selectedClip, "positionX", playhead),
        positionY: getAnimatedValue(selectedClip, "positionY", playhead),
      }
    : null;
  const visualOverlay =
    previewSelectedClip &&
    previewSelectedClip.track === "video" &&
    playhead >= previewSelectedClip.start &&
    playhead < clipEnd(previewSelectedClip)
      ? previewSelectedClip.kind === "text"
        ? getTextDimensions(previewSelectedClip, settings, playhead)
        : selectedAsset?.width && selectedAsset.height
          ? fitDimensions(
              selectedAsset.width,
              selectedAsset.height,
              settings.width,
              settings.height,
              previewSelectedClip.rotation,
              previewSelectedClip.scale,
            )
          : null
      : null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <div className="brand-mark">
            <Clapperboard size={19} />
          </div>
          <div className="brand-text">
            <strong>cutline</strong>
            <span>browser video editor</span>
          </div>
        </div>
        <div className="project-title-wrap">
          <input
            className="project-title"
            value={projectName}
            onChange={(event) => setProjectName(event.target.value)}
            aria-label="Project name"
          />
          <span className="save-indicator">
            <span className="save-dot" /> local project · v6
          </span>
        </div>
        <div className="top-actions">
          <button
            className="toolbar-button"
            onClick={() => projectInputRef.current?.click()}
            disabled={busy}
          >
            <FolderOpen size={15} /> Open
          </button>
          <button
            className="toolbar-button history-button"
            onClick={undo}
            disabled={busy || !canUndo}
            title="Undo · Ctrl+Z"
          >
            <RotateCcw size={14} /> Undo
          </button>
          <button
            className="toolbar-button history-button"
            onClick={redo}
            disabled={busy || !canRedo}
            title="Redo · Ctrl+U"
          >
            <RotateCw size={14} /> Redo
          </button>
          <button
            className="toolbar-button"
            onClick={saveProject}
            disabled={busy}
          >
            <Download size={15} /> Save project
          </button>
          <button
            className="toolbar-button primary"
            onClick={() => mediaInputRef.current?.click()}
            disabled={busy}
          >
            <Plus size={16} /> Add media
          </button>
          <button
            className="toolbar-button export-button"
            onClick={exportProject}
            disabled={busy || isBuffering || clips.length === 0}
          >
            <Upload size={15} />{" "}
            {settings.exportMode === "max-quality-mkv"
              ? "Export MKV"
              : "Export MP4"}
          </button>
        </div>
        <input
          ref={mediaInputRef}
          className="hidden-input"
          type="file"
          accept="video/*,audio/*,image/*,.mp4,.mov,.webm,.mkv,.mp3,.wav,.m4a,.aac,.ogg,.png,.jpg,.jpeg,.webp"
          multiple
          onChange={(event) => {
            if (event.target.files) void addMediaFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <input
          ref={projectInputRef}
          className="hidden-input"
          type="file"
          accept=".json,.cutline.json,application/json"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void openProject(file);
            event.target.value = "";
          }}
        />
      </header>

      <main className="workspace">
        <aside className="media-panel panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">PROJECT</span>
              <h2>Media library</h2>
            </div>
            <button
              className="icon-button"
              title="Add media"
              onClick={() => mediaInputRef.current?.click()}
            >
              <Plus size={17} />
            </button>
          </div>
          {missingAssets.length > 0 && (
            <div className="missing-callout">
              <div className="missing-callout-copy">
                <strong>
                  {missingAssets.length} file
                  {missingAssets.length === 1 ? "" : "s"} offline
                </strong>
                <span>Relink original media to continue.</span>
              </div>
              <button onClick={() => bulkRelinkRef.current?.click()}>
                Find files
              </button>
              <input
                ref={bulkRelinkRef}
                className="hidden-input"
                type="file"
                accept="video/*,audio/*,image/*"
                multiple
                onChange={(event) => {
                  void relinkMultiple(event.target.files);
                  event.target.value = "";
                }}
              />
            </div>
          )}
          {assets.length === 0 ? (
            <button
              className="empty-media"
              onClick={() => mediaInputRef.current?.click()}
            >
              <div className="empty-icon">
                <ImagePlus size={23} />
              </div>
              <strong>Import your footage</strong>
              <span>
                Files stay in this bin until you drag them onto a track or use
                +.
              </span>
              <em>
                Browse files <Plus size={12} />
              </em>
            </button>
          ) : (
            <div className="asset-list">
              {assets.map((asset) => (
                <div
                  className={`asset-item ${asset.missing ? "asset-missing" : ""}`}
                  key={asset.id}
                  draggable={!asset.missing}
                  onDragStart={(event) => {
                    event.dataTransfer.setData(
                      "application/x-cutline-asset",
                      asset.id,
                    );
                    event.dataTransfer.effectAllowed = "copy";
                  }}
                >
                  <div className={`asset-icon ${asset.kind}`}>
                    {asset.kind === "video" ? (
                      <Film size={16} />
                    ) : asset.kind === "audio" ? (
                      <Music2 size={16} />
                    ) : (
                      <ImageIcon size={16} />
                    )}
                  </div>
                  <div className="asset-info">
                    <strong title={asset.name}>{asset.name}</strong>
                    <span>
                      {asset.missing
                        ? "Missing media"
                        : `${asset.kind === "image" ? "Still image · 5 sec default" : `${formatTime(asset.duration)} · ${formatFileSize(asset.size)}`}`}
                    </span>
                  </div>
                  {asset.missing ? (
                    <label className="relink-mini">
                      Relink
                      <input
                        type="file"
                        accept={
                          asset.kind === "video"
                            ? "video/*"
                            : asset.kind === "audio"
                              ? "audio/*"
                              : "image/*"
                        }
                        onChange={(event) => {
                          const file = event.target.files?.[0];
                          if (file) void relinkAsset(asset.id, file);
                          event.target.value = "";
                        }}
                      />
                    </label>
                  ) : (
                    <button
                      className="asset-add"
                      title="Add to timeline (or drag onto a track)"
                      onClick={() => {
                        const type: TrackType =
                          asset.kind === "audio" ? "audio" : "video";
                        const track = trackForType(type);
                        const clip = createClip(
                          asset,
                          type,
                          track.id,
                          startOfTrack(track.id),
                        );
                        setClips((current) => [...current, clip]);
                        setSelectedClipId(clip.id);
                        setStatus(`Added another instance of ${asset.name}.`);
                      }}
                    >
                      <Plus size={15} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="panel-footnote">
            <HardDrive size={13} />
            <span>Nothing is uploaded. Your files stay in your browser.</span>
          </div>
        </aside>

        <section className="editor-column">
          <div className="preview-panel panel">
            <div className="preview-heading">
              <div className="preview-tab active">
                <Film size={14} /> Preview
              </div>
              <label className="preview-zoom-control">
                <span>Zoom</span>
                <input
                  aria-label="Preview size"
                  type="range"
                  min="50"
                  max="200"
                  step="10"
                  value={previewZoom}
                  onChange={(event) =>
                    setPreviewZoom(Number(event.target.value))
                  }
                />
                <b>{previewZoom}%</b>
              </label>
              <div className="preview-meta">
                {settings.width} × {settings.height} <span>·</span>{" "}
                {settings.fps} FPS
              </div>
              <button
                className="icon-button subtle"
                onClick={() => setShowHelp(true)}
                title="Editor help"
              >
                <CircleHelp size={16} />
              </button>
            </div>
            <div
              className="preview-stage-wrap"
              style={
                previewZoom > 100
                  ? { alignItems: "flex-start", justifyContent: "flex-start" }
                  : undefined
              }
            >
              <div
                className={`preview-stage ${settings.height > settings.width ? "portrait" : ""}`}
                ref={previewStageRef}
                style={
                  settings.height > settings.width
                    ? {
                        height: `${previewZoom}%`,
                        width: "auto",
                        maxWidth: "none",
                        flex: "0 0 auto",
                      }
                    : {
                        width: `${previewZoom}%`,
                        maxWidth: `${(840 * previewZoom) / 100}px`,
                        maxHeight: "none",
                        flex: "0 0 auto",
                      }
                }
              >
                <canvas
                  ref={previewRef}
                  width={settings.width}
                  height={settings.height}
                />
                {visualOverlay && previewSelectedClip && selectedClip && (
                  <PreviewTransformOverlay
                    key={selectedClip.id}
                    clip={previewSelectedClip}
                    dimensions={visualOverlay}
                    settings={settings}
                    stageRef={previewStageRef}
                    onChange={(patch) => {
                      for (const [property, value] of Object.entries(patch)) {
                        if (
                          typeof value === "number" &&
                          [
                            "rotation",
                            "scale",
                            "positionX",
                            "positionY",
                          ].includes(property)
                        ) {
                          updateAnimatedProperty(
                            selectedClip.id,
                            property as AnimatedProperty,
                            value,
                          );
                        }
                      }
                    }}
                  />
                )}
                {clips.filter((clip) => clip.track === "video").length ===
                  0 && (
                  <div className="preview-placeholder">
                    <div className="placeholder-mark">
                      <Clapperboard size={28} />
                    </div>
                    <strong>Your preview appears here</strong>
                    <span>
                      Add a text layer or import media and drag it from the
                      library onto a visual track.
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="preview-hint">
              Drag inside the frame to move · top handle to rotate · corner
              handle to scale
            </div>
            <div className="transport-bar">
              <div className="transport-left">
                <button
                  className="transport-button"
                  onClick={() => {
                    playheadRef.current = 0;
                    setPlayhead(0);
                    setPlayheadSnapped(false);
                    setIsPlaying(false);
                  }}
                  title="Go to start"
                >
                  <SkipStartIcon />
                </button>
                <button
                  className={`play-button ${isBuffering ? "buffering" : ""}`}
                  onClick={onPlayPause}
                  title={
                    isPlaying
                      ? "Pause"
                      : isBuffering
                        ? `Cancel buffering · ${Math.round(bufferingProgress * 100)}%`
                        : "Play"
                  }
                >
                  {isPlaying ? (
                    <Pause size={17} fill="currentColor" />
                  ) : isBuffering ? (
                    <X size={17} />
                  ) : (
                    <Play size={17} fill="currentColor" />
                  )}
                </button>
                <button
                  className="transport-button"
                  onClick={() => stepFrame(-1)}
                  title="Previous frame · &lt;"
                >
                  &lt;
                </button>
                <button
                  className="transport-button"
                  onClick={() => stepFrame(1)}
                  title="Next frame · &gt;"
                >
                  &gt;
                </button>
              </div>
              <div className="transport-scrub">
                <span className="time-readout">{formatTime(playhead)}</span>
                <input
                  aria-label="Playhead position"
                  type="range"
                  min="0"
                  max={Math.max(duration, 0.1)}
                  step="0.01"
                  value={Math.min(playhead, Math.max(duration, 0.1))}
                  onPointerDown={(event) => {
                    transportSnapRef.current = event.ctrlKey || event.metaKey;
                  }}
                  onPointerMove={(event) => {
                    if (event.buttons)
                      transportSnapRef.current = event.ctrlKey || event.metaKey;
                  }}
                  onPointerUp={() => {
                    transportSnapRef.current = false;
                  }}
                  onChange={(event) => {
                    const native = event.nativeEvent as Event & {
                      ctrlKey?: boolean;
                      metaKey?: boolean;
                    };
                    seekPlayhead(
                      Number(event.target.value),
                      transportSnapRef.current ||
                        Boolean(native.ctrlKey || native.metaKey),
                    );
                  }}
                />
                <span className="time-readout muted">
                  {formatTime(duration)}
                </span>
              </div>
            </div>
          </div>

          <div className="timeline-panel panel">
            <div className="timeline-heading">
              <div className="timeline-title">
                <span className="eyebrow">EDIT</span>
                <h2>Timeline</h2>
              </div>
              <div className="timeline-tools">
                <button
                  className="tool-button add-track-button"
                  onClick={addTextLayer}
                  disabled={busy}
                >
                  <Type size={13} /> Text
                </button>
                <button
                  className="tool-button add-track-button"
                  onClick={() => addTrack("video")}
                  disabled={busy}
                >
                  <Plus size={13} /> Video track
                </button>
                <button
                  className="tool-button add-track-button"
                  onClick={() => addTrack("audio")}
                  disabled={busy}
                >
                  <Plus size={13} /> Audio track
                </button>
                <button
                  className="tool-button"
                  onClick={splitSelectedClip}
                  disabled={!selectedClip || busy}
                >
                  <Split size={14} /> Split
                </button>
                <button
                  className="tool-button danger-tool"
                  onClick={deleteSelectedClip}
                  disabled={!selectedClip || busy}
                >
                  <Trash2 size={14} /> Delete
                </button>
              </div>
            </div>
            <div className="timeline-scroll" ref={timelineScrollRef}>
              <div
                className="timeline-content"
                ref={timelineContentRef}
                style={{ width: `${timelineWidth}px` }}
                onPointerDown={onTimelinePointerDown}
                onPointerMove={onTimelinePointerMove}
                onPointerUp={onTimelinePointerUp}
                onPointerCancel={onTimelinePointerUp}
                onDragOver={(event) => {
                  if (
                    event.dataTransfer.types.includes(
                      "application/x-cutline-asset",
                    )
                  )
                    event.preventDefault();
                }}
                onDrop={onTimelineDrop}
              >
                <div
                  className="timeline-ruler"
                  style={{ width: `${timelineWidth}px` }}
                >
                  {Array.from(
                    { length: Math.ceil(rulerDuration / 5) + 1 },
                    (_, index) => index * 5,
                  ).map((second) => (
                    <div
                      className="ruler-mark"
                      key={second}
                      style={{
                        left: `${LABEL_WIDTH + second * PIXELS_PER_SECOND}px`,
                      }}
                    >
                      <span />
                      {formatTime(second).slice(0, 5)}
                    </div>
                  ))}
                </div>
                <div
                  className="timeline-lanes"
                  style={{ width: `${timelineWidth}px` }}
                >
                  {orderedTracks.map((track) => (
                    <div
                      className={`timeline-lane ${track.type}-lane`}
                      key={track.id}
                      data-track-id={track.id}
                      data-track-type={track.type}
                    >
                      <div className="lane-label">
                        <span className="lane-icon">
                          {track.type === "video" ? (
                            <Film size={13} />
                          ) : (
                            <AudioLines size={13} />
                          )}
                        </span>
                        <strong>{track.name}</strong>
                        <small>
                          {track.type === "video" ? "VISUAL" : "SOUND"}
                        </small>
                      </div>
                      <div className="lane-track" />
                      {clips
                        .filter((clip) => clip.trackId === track.id)
                        .map((clip) => (
                          <TimelineBlock
                            key={clip.id}
                            clip={clip}
                            assets={assets}
                            allClips={clips}
                            selected={selectedClipId === clip.id}
                            onSelect={() => {
                              setSelectedClipId(clip.id);
                              setIsPlaying(false);
                            }}
                            onMove={moveTimelineClip}
                          />
                        ))}
                    </div>
                  ))}
                </div>
                <div
                  className={`playhead-line ${playheadSnapped ? "snapped" : ""}`}
                  style={{
                    left: `${LABEL_WIDTH + playhead * PIXELS_PER_SECOND}px`,
                  }}
                >
                  <button
                    className="playhead-head"
                    aria-label="Drag playhead"
                    title={`Playhead · ${formatTime(playhead)}${playheadSnapped ? " · snapped to clip edge" : ""}`}
                  />
                </div>
                {clips.length === 0 && (
                  <div className="timeline-empty-overlay">
                    Add a Text layer or drag media from the library onto a
                    track.
                  </div>
                )}
              </div>
            </div>
            <div className="timeline-footer">
              <span>
                {clips.length} clip{clips.length === 1 ? "" : "s"}
              </span>
              <span>
                {tracks.filter((track) => track.type === "video").length} visual
                track
                {tracks.filter((track) => track.type === "video").length === 1
                  ? ""
                  : "s"}
              </span>
              <span>
                {tracks.filter((track) => track.type === "audio").length} audio
                track
                {tracks.filter((track) => track.type === "audio").length === 1
                  ? ""
                  : "s"}
              </span>
              <span>{formatTime(duration)} total</span>
              <span className="timeline-tip">
                Hold Ctrl while dragging clips or scrubbing to snap to clip
                edges · drag media from the library onto a track
              </span>
            </div>
          </div>
        </section>

        <aside className="properties-panel panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">ADJUST</span>
              <h2>Properties</h2>
            </div>
            <Settings2 size={17} className="heading-icon" />
          </div>
          {selectedClip ? (
            <div className="properties-content">
              <div className="selected-file">
                <div
                  className={`asset-icon ${selectedClip.kind === "text" ? "text" : (selectedAsset?.kind ?? selectedClip.track)}`}
                >
                  {selectedClip.kind === "text" ? (
                    <Type size={16} />
                  ) : selectedAsset?.kind === "image" ? (
                    <ImageIcon size={16} />
                  ) : selectedClip.track === "video" ? (
                    <Film size={16} />
                  ) : (
                    <Music2 size={16} />
                  )}
                </div>
                <div>
                  <strong>
                    {selectedClip.kind === "text"
                      ? selectedClip.textContent?.split(/\r?\n/)[0] ||
                        "Text layer"
                      : (selectedAsset?.name ?? "Unknown media")}
                  </strong>
                  <span>
                    {selectedClip.kind === "text"
                      ? "Text layer"
                      : selectedClip.track === "video"
                        ? "Visual clip"
                        : "Audio clip"}{" "}
                    · {formatTime(clipDuration(selectedClip))}
                  </span>
                </div>
              </div>
              <PropertySection title="Timing">
                <PropertyInput
                  label="Timeline start"
                  suffix="sec"
                  value={selectedClip.start}
                  onChange={(value) => changeNumber("start", value)}
                />
                <PropertyInput
                  label="Source in"
                  suffix="sec"
                  value={selectedClip.inPoint}
                  onChange={(value) => changeNumber("inPoint", value)}
                />
                <PropertyInput
                  label="Source out"
                  suffix="sec"
                  value={selectedClip.outPoint}
                  onChange={(value) => changeNumber("outPoint", value)}
                />
              </PropertySection>
              <PropertySection title="Fades">
                <PropertyInput
                  label="Fade in"
                  suffix="sec"
                  value={selectedClip.fadeIn}
                  onChange={(value) => changeNumber("fadeIn", value)}
                />
                <PropertyInput
                  label="Fade out"
                  suffix="sec"
                  value={selectedClip.fadeOut}
                  onChange={(value) => changeNumber("fadeOut", value)}
                />
                <p className="property-hint">
                  Visual fades change opacity. Audio fades change volume.
                </p>
              </PropertySection>
              <PropertySection title="Keyframes">
                <label className="auto-key-row">
                  <span>
                    <strong>Auto-key</strong>
                    <small>
                      Editing values writes keyframes at the playhead; turn this
                      on to animate properties that are not keyed yet.
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    checked={autoKeyEnabled}
                    onChange={(event) =>
                      setAutoKeyEnabled(event.target.checked)
                    }
                  />
                  <i />
                </label>
                <div className="keyframe-info">
                  <span>Playhead</span>
                  <strong>{formatTime(playhead)}</strong>
                  <span>·</span>
                  <span>
                    {Object.values(selectedClip.keyframes ?? {}).reduce(
                      (count, frames) => count + (frames?.length ?? 0),
                      0,
                    )}{" "}
                    keyframes on this clip
                  </span>
                </div>
                <p className="property-hint">
                  Use the diamond buttons beside animated controls to add or
                  update a keyframe. Move the playhead and change the value
                  again to create motion. Keyframes move with their clip.
                </p>
              </PropertySection>
              {selectedClip.kind === "text" && (
                <PropertySection title="Text layer">
                  <label className="text-property-label">
                    Text content
                    <textarea
                      rows={3}
                      value={selectedClip.textContent ?? ""}
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textContent: event.target.value,
                        })
                      }
                      placeholder="Write your text…"
                    />
                  </label>
                  <label className="text-property-label">
                    Font
                    <select
                      value={
                        selectedClip.textFontFamily ??
                        "Segoe Print, Comic Sans MS, cursive"
                      }
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textFontFamily: event.target.value,
                        })
                      }
                    >
                      <option value="cursive">Handwriting · cursive</option>
                      <option value="Segoe Print, Comic Sans MS, cursive">
                        Handwritten · Segoe Print
                      </option>
                      <option value="Brush Script MT, cursive">
                        Brush Script
                      </option>
                      <option value="Comic Sans MS, cursive">
                        Casual rounded
                      </option>
                      <option value="Georgia, serif">Georgia · serif</option>
                      <option value="Arial, sans-serif">
                        Arial · sans serif
                      </option>
                      <option value="Trebuchet MS, sans-serif">
                        Trebuchet
                      </option>
                      <option value={'"Pixelify Sans", sans-serif'}>
                        Pixelify Sans
                      </option>
                    </select>
                  </label>
                  <PropertyInput
                    label="Font size"
                    suffix="px"
                    value={selectedClip.textFontSize ?? 96}
                    onChange={(value) =>
                      updateClip(selectedClip.id, {
                        textFontSize: Math.max(8, Math.min(800, value)),
                      })
                    }
                  />
                  <label className="text-property-label">
                    Weight
                    <select
                      value={selectedClip.textFontWeight ?? 500}
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textFontWeight: Number(event.target.value),
                        })
                      }
                    >
                      <option value={400}>Regular</option>
                      <option value={500}>Medium</option>
                      <option value={600}>Semi-bold</option>
                      <option value={700}>Bold</option>
                    </select>
                  </label>
                  <label className="text-color-label">
                    Text color
                    <input
                      type="color"
                      value={selectedClip.textColor ?? "#ffffff"}
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textColor: event.target.value,
                        })
                      }
                    />
                  </label>
                  <label className="text-property-label">
                    Alignment
                    <select
                      value={selectedClip.textAlign ?? "center"}
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textAlign: event.target.value as
                            | "left"
                            | "center"
                            | "right",
                        })
                      }
                    >
                      <option value="left">Left</option>
                      <option value="center">Center</option>
                      <option value="right">Right</option>
                    </select>
                  </label>
                  <label className="text-property-label">
                    Animation
                    <select
                      value={selectedClip.textAnimation ?? "write-on"}
                      onChange={(event) =>
                        updateClip(selectedClip.id, {
                          textAnimation: event.target.value as
                            | "none"
                            | "write-on"
                            | "typewriter",
                        })
                      }
                    >
                      <option value="write-on">
                        Handwriting-style write on
                      </option>
                      <option value="typewriter">
                        Typewriter · character by character
                      </option>
                      <option value="none">No animation</option>
                    </select>
                  </label>
                  {(selectedClip.textAnimation ?? "write-on") !== "none" && (
                    <PropertyInput
                      label="Animation duration"
                      suffix="sec"
                      value={selectedClip.textAnimationDuration ?? 2}
                      onChange={(value) =>
                        updateClip(selectedClip.id, {
                          textAnimationDuration: Math.max(
                            0.05,
                            Math.min(clipDuration(selectedClip), value),
                          ),
                        })
                      }
                    />
                  )}
                  <p className="property-hint">
                    Write-on reveals each line progressively from left to right
                    with a slanted pen-like edge. For the closest handwritten
                    look, choose a cursive font installed on your device.
                  </p>
                </PropertySection>
              )}
              {selectedClip.kind !== "text" && (
                <PropertySection title="Audio">
                  <PercentControl
                    label={
                      <>
                        <Volume2 size={13} /> Clip volume
                      </>
                    }
                    value={
                      getAnimatedValue(selectedClip, "volume", playhead) * 100
                    }
                    min={0}
                    max={100}
                    step={1}
                    onChange={(value) => changeNumber("volume", value / 100)}
                    keyframe={keyframeControl(selectedClip, "volume")}
                  />
                  {selectedClip.track === "video" &&
                    selectedAsset?.kind === "video" && (
                      <label className="toggle-row">
                        <span>Original video sound</span>
                        <input
                          type="checkbox"
                          checked={selectedClip.sourceAudioEnabled}
                          onChange={(event) =>
                            updateClip(selectedClip.id, {
                              sourceAudioEnabled: event.target.checked,
                            })
                          }
                        />
                        <i />
                      </label>
                    )}
                  {selectedClip.track === "video" &&
                    selectedAsset?.kind === "video" && (
                      <button className="wide-action" onClick={detachAudio}>
                        <AudioLines size={14} /> Separate audio to track
                      </button>
                    )}
                </PropertySection>
              )}
              {selectedClip.track === "video" && (
                <PropertySection title="Compositing">
                  <PercentControl
                    label="Opacity"
                    value={
                      getAnimatedValue(selectedClip, "opacity", playhead) * 100
                    }
                    min={0}
                    max={100}
                    step={1}
                    onChange={(value) => changeNumber("opacity", value / 100)}
                    keyframe={keyframeControl(selectedClip, "opacity")}
                  />
                </PropertySection>
              )}
              {selectedClip.track === "video" && (
                <PropertySection title="Transform · mouse or values">
                  <div className="rotate-row">
                    <button
                      className="tool-button"
                      onClick={() =>
                        updateAnimatedProperty(
                          selectedClip.id,
                          "rotation",
                          getAnimatedValue(selectedClip, "rotation", playhead) -
                            90,
                        )
                      }
                    >
                      <RotateCcw size={14} /> -90°
                    </button>
                    <button
                      className="tool-button"
                      onClick={() =>
                        updateAnimatedProperty(
                          selectedClip.id,
                          "rotation",
                          getAnimatedValue(selectedClip, "rotation", playhead) +
                            90,
                        )
                      }
                    >
                      <RotateCcw className="flip-icon" size={14} /> +90°
                    </button>
                  </div>
                  <PropertyInput
                    label="Rotation"
                    suffix="deg"
                    value={getAnimatedValue(selectedClip, "rotation", playhead)}
                    onChange={(value) => changeNumber("rotation", value)}
                    keyframe={keyframeControl(selectedClip, "rotation")}
                  />
                  <PercentControl
                    label="Scale"
                    value={getAnimatedValue(selectedClip, "scale", playhead)}
                    min={5}
                    max={800}
                    step={1}
                    onChange={(value) => changeNumber("scale", value)}
                    keyframe={keyframeControl(selectedClip, "scale")}
                  />
                  <PropertyInput
                    label="Position X"
                    suffix="px"
                    value={getAnimatedValue(
                      selectedClip,
                      "positionX",
                      playhead,
                    )}
                    onChange={(value) => changeNumber("positionX", value)}
                    keyframe={keyframeControl(selectedClip, "positionX")}
                  />
                  <PropertyInput
                    label="Position Y"
                    suffix="px"
                    value={getAnimatedValue(
                      selectedClip,
                      "positionY",
                      playhead,
                    )}
                    onChange={(value) => changeNumber("positionY", value)}
                    keyframe={keyframeControl(selectedClip, "positionY")}
                  />
                  <button
                    className="wide-action secondary-action"
                    onClick={() => {
                      updateAnimatedProperty(selectedClip.id, "rotation", 0);
                      updateAnimatedProperty(selectedClip.id, "scale", 100);
                      updateAnimatedProperty(selectedClip.id, "positionX", 0);
                      updateAnimatedProperty(selectedClip.id, "positionY", 0);
                    }}
                  >
                    Reset transform
                  </button>
                </PropertySection>
              )}
              <button className="delete-wide" onClick={deleteSelectedClip}>
                <Trash2 size={14} /> Remove clip from timeline
              </button>
            </div>
          ) : (
            <div className="no-selection">
              <div className="no-selection-icon">
                <Settings2 size={20} />
              </div>
              <strong>No clip selected</strong>
              <span>
                Select a clip on the timeline to edit its timing, fades, sound
                and transform.
              </span>
            </div>
          )}
          <div className="export-settings">
            <div className="settings-title">
              <span className="eyebrow">PROJECT</span>
              <h3>Project settings</h3>
            </div>
            <label className="setting-label">
              Project length · seconds
              <input
                type="number"
                min={Math.max(1, Math.ceil(getTimelineDuration(clips)))}
                max={1200}
                step={1}
                value={Math.max(1, duration)}
                onChange={(event) => {
                  const next = Math.max(
                    getTimelineDuration(clips),
                    Math.min(1200, Number(event.target.value) || 1),
                  );
                  setSettings((current) => ({
                    ...current,
                    projectDuration: next,
                  }));
                }}
              />
            </label>
            <label className="setting-label color-setting-label">
              Preview / export background
              <div className="color-input-row">
                <input
                  type="color"
                  value={settings.background}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      background: event.target.value,
                    }))
                  }
                />
                <span>{settings.background.toUpperCase()}</span>
                <button
                  type="button"
                  className="small-reset-button"
                  onClick={() =>
                    setSettings((current) => ({
                      ...current,
                      background: DEFAULT_SETTINGS.background,
                    }))
                  }
                >
                  Reset
                </button>
              </div>
            </label>
            <div className="settings-title export-heading">
              <span className="eyebrow">OUTPUT</span>
              <h3>Export settings</h3>
            </div>
            <label className="setting-label">
              Export format
              <select
                value={settings.exportMode}
                onChange={(event) =>
                  setSettings((current) => ({
                    ...current,
                    exportMode: event.target
                      .value as ProjectSettings["exportMode"],
                  }))
                }
              >
                <option value="mp4">MP4 · H.264 · high quality</option>
                <option value="max-quality-mkv">
                  MKV · VP9 q=0 + PCM · maximum quality
                </option>
              </select>
            </label>
            <label className="setting-label">
              Resolution
              <select
                value={`${settings.width}x${settings.height}`}
                onChange={(event) => {
                  const selected = RESOLUTIONS.find(
                    (resolution) =>
                      `${resolution.width}x${resolution.height}` ===
                      event.target.value,
                  );
                  if (selected)
                    setSettings((current) => ({
                      ...current,
                      width: selected.width,
                      height: selected.height,
                    }));
                }}
              >
                {RESOLUTIONS.map((resolution) => (
                  <option
                    key={resolution.label}
                    value={`${resolution.width}x${resolution.height}`}
                  >
                    {resolution.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="setting-label">
              Frame rate
              <select
                value={settings.fps}
                onChange={(event) =>
                  setSettings((current) => ({
                    ...current,
                    fps: Number(event.target.value),
                  }))
                }
              >
                <option value={24}>24 FPS</option>
                <option value={25}>25 FPS</option>
                <option value={30}>30 FPS</option>
                <option value={60}>60 FPS</option>
              </select>
            </label>
            {settings.exportMode === "max-quality-mkv" && (
              <p className="quality-note">
                Uses VP9 quantizer 0 (minimum quantization) and uncompressed
                32-bit float PCM. This is the highest-quality browser export
                path here, but VP9 q=0 is not a universal mathematical guarantee
                of lossless video. Frames are decoded and composited before
                encoding, so the original compressed source bitstream is not
                preserved. Expect very large files and slower exports.
              </p>
            )}
            {settings.exportMode === "mp4" && (
              <p className="quality-note">
                H.264 uses very-high quality encoding, but MP4 export is still
                lossy. Use the MKV master when minimizing encoding loss matters
                most.
              </p>
            )}
            <div
              className={`acceleration-note ${webCodecsAvailable ? "supported" : "unsupported"}`}
            >
              <Gauge size={14} />
              <span>
                {webCodecsAvailable
                  ? settings.exportMode === "max-quality-mkv"
                    ? "WebCodecs available · VP9 q=0 requested (software encoder preferred)"
                    : "WebCodecs available · hardware acceleration requested"
                  : "WebCodecs unavailable in this browser"}
              </span>
            </div>
          </div>
        </aside>
      </main>

      <footer className="statusbar">
        <div className="status-left">
          <span className={`status-pulse ${isBuffering ? "buffering" : ""}`} />
          {status}
        </div>
        <div className="status-right">
          <span>LOCAL ONLY</span>
          <span className="status-divider" />
          <span>Cutline v6.0</span>
        </div>
      </footer>

      {busy && exportMessage && (
        <div className="export-overlay">
          <div className="export-dialog">
            <div className="export-dialog-icon">
              <Clapperboard size={22} />
            </div>
            <h2>
              {exportProgress >= 1 ? "Export ready" : "Rendering your video"}
            </h2>
            <p>{exportMessage}</p>
            <div className="progress-track">
              <div style={{ width: `${Math.round(exportProgress * 100)}%` }} />
            </div>
            <div className="progress-meta">
              <span>{Math.round(exportProgress * 100)}%</span>
              <span>
                {settings.exportMode === "max-quality-mkv"
                  ? "MKV · VP9 + PCM"
                  : "MP4 · H.264"}
              </span>
            </div>
          </div>
        </div>
      )}

      {showHelp && (
        <div className="modal-backdrop" onClick={() => setShowHelp(false)}>
          <div
            className="help-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-title">
              <div>
                <span className="eyebrow">QUICK GUIDE</span>
                <h2>Working in Cutline</h2>
              </div>
              <button
                className="icon-button"
                onClick={() => setShowHelp(false)}
              >
                <X size={17} />
              </button>
            </div>
            <div className="help-list">
              <HelpItem
                number="01"
                title="Add tracks and layer media"
                text="Add as many video or audio tracks as you need. New video tracks appear above earlier visual tracks, so clips can be layered over one another."
              />
              <HelpItem
                number="02"
                title="Move clips, snap and scrub"
                text="Imported files stay in the media library until you drag them onto a track or press +. Drag clips to move them; hold Ctrl while dragging clips or scrubbing the playhead to snap to clip edges. Drag the playhead tab or ruler to scrub."
              />
              <HelpItem
                number="03"
                title="Transform in the preview"
                text="Select a visible video, image or text clip. Drag inside its outline to move it, the top handle to rotate freely, and the corner handle to scale it. Text layers include font, color, alignment and write-on/typewriter animation controls."
              />
              <HelpItem
                number="04"
                title="Images"
                text="Import still images just like video. Each image starts as a five-second visual clip; trim its duration using Source out and place it on any visual track."
              />
              <HelpItem
                number="05"
                title="Save and move devices"
                text="Save project creates a JSON edit file with tracks, timings and transforms. Keep original media files separately. Open the JSON on another computer and relink any files Cutline cannot find."
              />
              <HelpItem
                number="06"
                title="Smooth playback"
                text="Press Play to buffer clips near the playhead. Use < and > to move one frame backward or forward. Selecting a clip does not move the playhead."
              />
              <HelpItem
                number="07"
                title="Export"
                text="Choose high-quality MP4 or the maximum-quality VP9 q=0 + uncompressed PCM MKV option. It minimizes encoding loss, but does not promise mathematically lossless video or preserve the original compressed source streams."
              />
              <HelpItem
                number="08"
                title="Project settings and shortcuts"
                text="Set the project length and preview/export background in Project settings. Use < and > for single-frame stepping, Ctrl+Z to undo and Ctrl+U to redo. Use the preview Zoom slider to enlarge the canvas. Animate volume, opacity, scale, rotation and position with diamond keyframes or Auto-key."
              />
              <HelpItem
                number="09"
                title="Text and writing animation"
                text="Choose Text above the timeline to create a text clip on the top visual track. Edit its wording, font, size, weight, color and alignment in Properties. The write-on mode reveals the handwriting-style font progressively; Typewriter reveals one character at a time. Both are included in export."
              />
            </div>
            <div className="help-bottom">
              <Check size={15} /> Your media is processed locally and is not
              uploaded.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function TimelineBlock({
  clip,
  assets,
  allClips,
  selected,
  onSelect,
  onMove,
}: {
  clip: TimelineClip;
  assets: MediaAsset[];
  allClips: TimelineClip[];
  selected: boolean;
  onSelect: () => void;
  onMove: (clipId: string, start: number, trackId: string) => void;
}) {
  const asset = assets.find((item) => item.id === clip.assetId);
  const dragRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    start: number;
    moved: boolean;
  } | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    start: number;
    deltaY: number;
    snapped: boolean;
  } | null>(null);

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect();
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      start: clip.start,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.x;
    const deltaY = event.clientY - drag.y;
    if (Math.abs(deltaX) > 2 || Math.abs(deltaY) > 2) drag.moved = true;
    const tentative = Math.max(0, drag.start + deltaX / PIXELS_PER_SECOND);
    const snapped =
      event.ctrlKey || event.metaKey
        ? snapClipStart(tentative, clip, allClips)
        : { start: tentative, snapped: false };
    setDragPreview({ start: snapped.start, deltaY, snapped: snapped.snapped });
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId && drag.moved) {
      // Ignore the dragged block itself while finding the lane underneath the pointer.
      const lane = document
        .elementsFromPoint(event.clientX, event.clientY)
        .map((element) => element.closest<HTMLElement>("[data-track-id]"))
        .find(
          (element) =>
            element?.dataset.trackId &&
            element.dataset.trackType === clip.track,
        );
      const tentative = Math.max(
        0,
        drag.start + (event.clientX - drag.x) / PIXELS_PER_SECOND,
      );
      const snapped =
        event.ctrlKey || event.metaKey
          ? snapClipStart(tentative, clip, allClips)
          : { start: tentative, snapped: false };
      onMove(clip.id, snapped.start, lane?.dataset.trackId ?? clip.trackId);
    }
    dragRef.current = null;
    setDragPreview(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onPointerCancel = (event: ReactPointerEvent<HTMLButtonElement>) => {
    dragRef.current = null;
    setDragPreview(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const start = dragPreview?.start ?? clip.start;
  const left = LABEL_WIDTH + start * PIXELS_PER_SECOND;
  const width = Math.max(30, clipDuration(clip) * PIXELS_PER_SECOND);
  const displayName =
    clip.kind === "text"
      ? clip.textContent?.split(/\r?\n/)[0] || "Text layer"
      : (asset?.name ?? "Missing media");
  return (
    <button
      className={`timeline-block ${clip.track} ${asset?.kind === "image" ? "image-clip" : ""} ${clip.kind === "text" ? "text-clip" : ""} ${selected ? "selected" : ""} ${asset?.missing ? "missing-block" : ""} ${dragPreview ? "dragging" : ""} ${dragPreview?.snapped ? "snapped" : ""}`}
      style={{
        left: `${left}px`,
        width: `${width}px`,
        transform: dragPreview
          ? `translateY(${dragPreview.deltaY}px)`
          : undefined,
        pointerEvents: dragPreview ? "none" : undefined,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      title={`${displayName} · ${formatTime(clip.start)} — ${formatTime(clipEnd(clip))} · Drag to move between tracks · hold Ctrl to snap to clip edges`}
    >
      <span className="block-icon">
        {clip.kind === "text" ? (
          <Type size={12} />
        ) : asset?.kind === "image" ? (
          <ImageIcon size={12} />
        ) : clip.track === "video" ? (
          <Film size={12} />
        ) : (
          <Music2 size={12} />
        )}
      </span>
      <span className="block-name">{displayName}</span>
      <span
        className="block-fade"
        style={{
          width: `${Math.min(50, (clip.fadeIn / Math.max(0.1, clipDuration(clip))) * 100)}%`,
        }}
      />
      <span
        className="block-fade end"
        style={{
          width: `${Math.min(50, (clip.fadeOut / Math.max(0.1, clipDuration(clip))) * 100)}%`,
        }}
      />
      {[
        ...new Set(
          Object.values(clip.keyframes ?? {}).flatMap(
            (frames) =>
              frames?.map((frame) => Number(frame.time.toFixed(3))) ?? [],
          ),
        ),
      ].map((time) => (
        <span
          key={time}
          className="timeline-keyframe-marker"
          style={{
            left: `${Math.max(0, Math.min(100, (time / Math.max(0.001, clipDuration(clip))) * 100))}%`,
          }}
          title={`Keyframe · ${formatTime(time)} into clip`}
        />
      ))}
    </button>
  );
}

function PreviewTransformOverlay({
  clip,
  dimensions,
  settings,
  stageRef,
  onChange,
}: {
  clip: TimelineClip;
  dimensions: { width: number; height: number };
  settings: ProjectSettings;
  stageRef: RefObject<HTMLDivElement | null>;
  onChange: (patch: Partial<TimelineClip>) => void;
}) {
  const gestureRef = useRef<{
    pointerId: number;
    mode: "move" | "rotate" | "scale";
    startX: number;
    startY: number;
    startPositionX: number;
    startPositionY: number;
    startRotation: number;
    startScale: number;
    startAngle: number;
    startDistance: number;
  } | null>(null);

  const begin = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const target = event.target as HTMLElement;
    const mode =
      (target.closest<HTMLElement>("[data-transform-handle]")?.dataset
        .transformHandle as "rotate" | "scale" | undefined) ?? "move";
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const centerX =
      rect.left + rect.width * (0.5 + (clip.positionX || 0) / settings.width);
    const centerY =
      rect.top + rect.height * (0.5 + (clip.positionY || 0) / settings.height);
    gestureRef.current = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startPositionX: clip.positionX || 0,
      startPositionY: clip.positionY || 0,
      startRotation: clip.rotation,
      startScale: clip.scale,
      startAngle: Math.atan2(event.clientY - centerY, event.clientX - centerX),
      startDistance: Math.max(
        1,
        Math.hypot(event.clientX - centerX, event.clientY - centerY),
      ),
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (gesture.mode === "move") {
      onChange({
        positionX:
          gesture.startPositionX +
          ((event.clientX - gesture.startX) / rect.width) * settings.width,
        positionY:
          gesture.startPositionY +
          ((event.clientY - gesture.startY) / rect.height) * settings.height,
      });
      return;
    }
    const centerX =
      rect.left + rect.width * (0.5 + gesture.startPositionX / settings.width);
    const centerY =
      rect.top + rect.height * (0.5 + gesture.startPositionY / settings.height);
    const distance = Math.max(
      1,
      Math.hypot(event.clientX - centerX, event.clientY - centerY),
    );
    if (gesture.mode === "rotate") {
      const angle = Math.atan2(
        event.clientY - centerY,
        event.clientX - centerX,
      );
      let delta = (angle - gesture.startAngle) * (180 / Math.PI);
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      onChange({ rotation: gesture.startRotation + delta });
    } else {
      onChange({
        scale: Math.max(
          5,
          Math.min(
            800,
            gesture.startScale * (distance / gesture.startDistance),
          ),
        ),
      });
    }
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>) => {
    gestureRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const left =
    ((settings.width / 2 + (clip.positionX || 0) - dimensions.width / 2) /
      settings.width) *
    100;
  const top =
    ((settings.height / 2 + (clip.positionY || 0) - dimensions.height / 2) /
      settings.height) *
    100;
  return (
    <div
      className="transform-overlay"
      style={{
        left: `${left}%`,
        top: `${top}%`,
        width: `${(dimensions.width / settings.width) * 100}%`,
        height: `${(dimensions.height / settings.height) * 100}%`,
        transform: `rotate(${clip.rotation}deg)`,
      }}
      onPointerDown={begin}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <span
        className="transform-handle rotate-handle"
        data-transform-handle="rotate"
        title="Drag to rotate freely"
      >
        <span />
      </span>
      <span
        className="transform-handle scale-handle top-left"
        data-transform-handle="scale"
        title="Drag to resize"
      />
      <span
        className="transform-handle scale-handle top-right"
        data-transform-handle="scale"
        title="Drag to resize"
      />
      <span
        className="transform-handle scale-handle bottom-left"
        data-transform-handle="scale"
        title="Drag to resize"
      />
      <span
        className="transform-handle scale-handle bottom-right"
        data-transform-handle="scale"
        title="Drag to resize"
      />
    </div>
  );
}

function PropertySection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="property-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

type KeyframeControlState = {
  count: number;
  active: boolean;
  disabled: boolean;
  onAdd: () => void;
  onRemove: () => void;
};

function KeyframeActions({ control }: { control?: KeyframeControlState }) {
  if (!control) return null;
  return (
    <span className="keyframe-actions">
      <button
        type="button"
        className={`keyframe-diamond ${control.active ? "active" : ""}`}
        disabled={control.disabled}
        onClick={control.onAdd}
        title="Add or update keyframe at the playhead"
      >
        {control.active ? "◆" : "◇"}
      </button>
      {control.active && (
        <button
          type="button"
          className="keyframe-remove"
          disabled={control.disabled}
          onClick={control.onRemove}
          title="Remove keyframe at the playhead"
        >
          ×
        </button>
      )}
      <small>{control.count || ""}</small>
    </span>
  );
}

function PropertyInput({
  label,
  suffix,
  value,
  onChange,
  keyframe,
}: {
  label: string;
  suffix: string;
  value: number;
  onChange: (value: number) => void;
  keyframe?: KeyframeControlState;
}) {
  return (
    <label className="property-input">
      <span>{label}</span>
      <div>
        <input
          type="number"
          step="0.05"
          value={Number(value.toFixed(2))}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <em>{suffix}</em>
        <KeyframeActions control={keyframe} />
      </div>
    </label>
  );
}

function PercentControl({
  label,
  value,
  min,
  max,
  step,
  onChange,
  keyframe,
}: {
  label: ReactNode;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  keyframe?: KeyframeControlState;
}) {
  const safeValue = Math.max(min, Math.min(max, value));
  return (
    <div className="percent-control-wrap">
      <div className="volume-label">
        <span>{label}</span>
      </div>
      <div className="percent-control">
        <input
          className="range-input"
          aria-label={typeof label === "string" ? label : "Animated percentage"}
          type="range"
          min={min}
          max={max}
          step={step}
          value={safeValue}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <div className="percent-number">
          <input
            type="number"
            min={min}
            max={max}
            step={step}
            value={Number(safeValue.toFixed(2))}
            onChange={(event) => onChange(Number(event.target.value))}
          />
          <em>%</em>
        </div>
        <KeyframeActions control={keyframe} />
      </div>
    </div>
  );
}

function HelpItem({
  number,
  title,
  text,
}: {
  number: string;
  title: string;
  text: string;
}) {
  return (
    <div className="help-item">
      <span>{number}</span>
      <div>
        <strong>{title}</strong>
        <p>{text}</p>
      </div>
    </div>
  );
}

function SkipStartIcon() {
  return (
    <span className="skip-start-icon">
      <span />
      <span />
    </span>
  );
}

export default App;
