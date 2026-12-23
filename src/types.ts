export type TrackType = "video" | "audio";
export type AssetKind = "video" | "audio" | "image";

export interface TimelineTrack {
  id: string;
  name: string;
  type: TrackType;
}

export interface MediaAsset {
  id: string;
  name: string;
  size: number;
  lastModified: number;
  mimeType: string;
  kind: AssetKind;
  duration: number;
  width?: number;
  height?: number;
  file: File | null;
  url: string | null;
  missing: boolean;
}

export type TextAnimation = "none" | "write-on" | "typewriter";

export type AnimatedProperty =
  | "volume"
  | "opacity"
  | "scale"
  | "rotation"
  | "positionX"
  | "positionY";

export interface ClipKeyframe {
  /** Time in seconds relative to the beginning of its clip. */
  time: number;
  value: number;
}

export interface TimelineClip {
  id: string;
  /** Text clips are self-contained visual clips and do not reference a media asset. */
  kind?: "text";
  textContent?: string;
  textFontFamily?: string;
  textFontSize?: number;
  textFontWeight?: number;
  textColor?: string;
  textAlign?: "left" | "center" | "right";
  textAnimation?: TextAnimation;
  textAnimationDuration?: number;
  assetId: string;
  /** The media's lane family. Visual media (video + still images) use video tracks. */
  track: TrackType;
  /** Unique lane ID; multiple tracks of either type are supported. */
  trackId: string;
  start: number;
  inPoint: number;
  outPoint: number;
  volume: number;
  opacity: number;
  /** Keyframe arrays are stored by property; each keyframe time is clip-local. */
  keyframes?: Partial<Record<AnimatedProperty, ClipKeyframe[]>>;
  fadeIn: number;
  fadeOut: number;
  rotation: number;
  scale: number;
  /** Position offsets from the centre of the composition, in output pixels. */
  positionX: number;
  positionY: number;
  sourceAudioEnabled: boolean;
}

export type ExportMode = "mp4" | "max-quality-mkv";

export interface ProjectSettings {
  width: number;
  height: number;
  fps: number;
  background: string;
  /** Minimum project length in seconds; clips can extend the actual timeline beyond it. */
  projectDuration: number;
  exportMode: ExportMode;
}

export interface ProjectFile {
  app: "Cutline";
  schemaVersion: 6;
  projectName: string;
  savedAt: string;
  settings: ProjectSettings;
  tracks: TimelineTrack[];
  assets: Array<Omit<MediaAsset, "file" | "url" | "missing">>;
  clips: TimelineClip[];
}

export const DEFAULT_SETTINGS: ProjectSettings = {
  width: 1920,
  height: 1080,
  fps: 30,
  background: "#090a0d",
  projectDuration: 0,
  exportMode: "mp4",
};

export const DEFAULT_TRACKS: TimelineTrack[] = [
  { id: "video-1", name: "Video 1", type: "video" },
  { id: "audio-1", name: "Audio 1", type: "audio" },
];

export function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function clipDuration(clip: TimelineClip): number {
  return Math.max(0, clip.outPoint - clip.inPoint);
}

export function clipEnd(clip: TimelineClip): number {
  return clip.start + clipDuration(clip);
}
