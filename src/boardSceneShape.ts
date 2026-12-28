// Preserve missing fields on sparse/new scenes, but never silently replace an
// explicitly malformed scene container with an empty one before a write.
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readBoardSceneShape(value: unknown) {
  let data = value;
  if (typeof data === "string") data = data.trim() ? JSON.parse(data) : {};
  // Older clients wrapped serialized scenes in JSON strings.
  for (let depth = 0; depth < 2 && typeof data === "string"; depth++) data = JSON.parse(data);
  if (!record(data)) throw new Error("Invalid board scene");
  const { elements, appState, files } = data;
  if ((elements !== undefined && !Array.isArray(elements)) ||
      (appState !== undefined && !record(appState)) ||
      (files !== undefined && !record(files))) throw new Error("Invalid board scene");
  return { elements: elements ?? [], appState: appState ?? {}, files: files ?? {} };
}
