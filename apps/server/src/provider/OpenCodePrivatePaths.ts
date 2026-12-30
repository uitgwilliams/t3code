const blockedTerms = /test|fixture|mock|snapshot|data|env|key/;
const blockedWord = /^(?:spec|snap|log|doc)s?$/;

export function passesPrivateNameBlock(path: string): boolean {
  if (!path.isWellFormed() || /[\\\p{Cc}]/u.test(path)) return false;

  const lower = path.toLowerCase();
  if (
    lower.split("/").some((part) => !part || part.startsWith(".") || part === "node_modules") ||
    blockedTerms.test(lower)
  )
    return false;

  return !path
    .replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ")
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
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
