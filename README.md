# Cutline

Cutline is a simple, browser-based video editor built with React. It runs locally in your browser. It does not need a backend or an account, and your video, audio and image files are not uploaded to a server.

## Features

### Timeline and media

- Create as many video, image/text and audio tracks as you need.
- Layer videos, images and text overlays.
- Import media into the media library first. Imported files are not added to the timeline automatically.
- Drag media from the library onto a track, or use the add button.
- Move clips left and right, move them between compatible tracks, trim them and split them at the playhead.
- Hold **Ctrl** (or **Command** on macOS) while dragging clips or placing media to snap clip edges to nearby clips.
- Drag the playhead to scrub. Hold **Ctrl/Command** while scrubbing to snap it to the timeline start, clip edges and keyframes.
- Select a clip without moving the playhead.
- Use **`<`** and **`>`** to move one frame backward or forward.

### Editing and animation

- Fade video opacity in/out and fade audio volume in/out.
- Detach a video's audio and edit it separately on an audio track.
- Adjust clip volume, opacity, scale, rotation and X/Y position.
- Move, rotate and resize visual clips directly in the preview using the mouse transform handles.
- Change preview zoom from 50% to 200%.
- Add text overlays and edit their content, font family, size, weight, color and alignment.
- Animate text with a handwriting-style write-on reveal or a typewriter effect.
- Add keyframes for **volume, opacity, scale, rotation, X position and Y position**. Use the diamond control to set a keyframe at the playhead, or enable Auto-key.
- Keyframes interpolate between values.

### Project controls and shortcuts

- Set a minimum project duration and choose the background color in Project settings.
- Undo with **Ctrl+Z** and redo with **Ctrl+U**. The editor keeps the latest 10 edit snapshots while the page is open.
- Playback preloads media around the playhead and upcoming clips to reduce stutter. Buffering is browser-managed; it is not a full proxy or pre-render cache.

### Export

- **MP4:** H.264 video and AAC audio at very high quality. Hardware acceleration is requested when available.
- **MKV maximum-quality master:** VP9 quantizer 0 is requested for video, with uncompressed 32-bit float PCM audio.

The MKV option is intended to minimize encoding loss, but it is not a universal mathematical guarantee of lossless video. Cutline decodes and composites the timeline before encoding, so it does not preserve the original compressed video streams byte-for-byte. The MKV files can be much larger and take longer to export.

## Requirements

- Node.js **22+**.
- A modern desktop browser. Current Chrome or Edge is recommended, especially for WebCodecs export.
- WebCodecs must be available in the browser to export in this version.

## Run locally

From the project directory:

```bash
npm install
npm run dev
```

Open the local address printed by Vite.

## Saving and moving projects

Cutline saves edits as a `.cutline.json` project file. The project file stores the timeline, tracks, clip positions and trims, fades, transforms, text settings, keyframes and project settings. It also stores a media manifest used to find the original files again.

**The project file does not contain the actual video, audio or image files.** To continue editing on another computer:

1. Copy the `.cutline.json` file and all original media files to the other computer.
2. Open Cutline and load the project file.
3. Relink any missing media by selecting the files. You can relink items individually or use the batch file picker.
4. Save the project after making changes.

Cutline can match already-loaded media using file names and file sizes. It will not silently replace a missing source with an unrelated file.

This release uses project schema version **6**. Older project files are not automatically migrated. Keep a backup before manually editing project JSON.

## Fonts

Text layers use browser-rendered fonts. The selected font family is saved in the project, but font files are not embedded in the project itself. A font must be available on the computer that opens the project for the text to look the same.

To add a web font such as **Pixelify Sans**, load its stylesheet in `index.html` (for example, from Google Fonts) and add its CSS `font-family` value as an option in the text font selector in `src/App.tsx`. Web fonts loaded from an online provider require an internet connection; locally installed fonts or self-hosted web fonts are alternatives.

## Technology

- React and TypeScript
- Vite
- Mediabunny and WebCodecs for video encoding and muxing
- Canvas 2D for video composition and browser media elements for decoding and preview
- Web Audio API for audio mixing and fades

## License

The Cutline application code is licensed under the MIT License. Mediabunny is distributed under its own MPL-2.0 license; see the dependency's license for details.
