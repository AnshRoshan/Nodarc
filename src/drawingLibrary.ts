// Keep Excalidraw's stylesheet with its lazily imported runtime. Vite loads
// this chunk's CSS before resolving the dynamic import, so opening a board
// cannot render an unstyled canvas. Whiteboard sets the asset base first.
import "@excalidraw/excalidraw/index.css";

export {
  Excalidraw,
  reconcileElements,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
