const blockedTerms = /test|fixture|mock|snapshot|data|env|key/;
const blockedWord = /^(?:spec|snap|log|doc)s?$/;
const wordBoundary = /[^a-z]+/;

export function passesPrivateNameBlock(path: string): boolean {
  if (/[^ -~]|\\/.test(path)) return false;

  const lower = path.toLowerCase();
  if (
    lower.split("/").some((part) => !part || part.startsWith(".") || part === "node_modules") ||
    blockedTerms.test(lower) ||
    /SPEC|SNAP|LOG|DOC/.test(path) ||
    lower.split(wordBoundary).some((word) => blockedWord.test(word))
  )
    return false;

  return !path
    .replace(/([a-z])(?=[A-Z])/g, "$1 ")
    .replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ")
    .toLowerCase()
    .split(wordBoundary)
    .some((word) => blockedWord.test(word));
}

export function isAllowedPrivatePath(
  path: string,
  roots: ReadonlyArray<string>,
  endings: ReadonlyArray<string>,
): boolean {
  return (
    passesPrivateNameBlock(path) &&
    roots.some((root) => root.length > 0 && path.startsWith(root + "/")) &&
    endings.some((ending) => ending.length > 0 && path.endsWith(ending))
  );
}
