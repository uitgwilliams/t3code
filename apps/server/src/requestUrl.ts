import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

const FORWARDED_HOST_PATTERN = /^[a-z0-9.\-:[\]]+$/i;

function sanitizeForwardedHost(
  headers: HttpServerRequest.HttpServerRequest["headers"],
  protocol: "http" | "https",
): string | undefined {
  if (
    headers["cf-ray"] !== undefined ||
    headers["cf-connecting-ip"] !== undefined ||
    headers["cf-visitor"] !== undefined ||
    headers.forwarded !== undefined ||
    headers.via !== undefined ||
    Object.keys(headers).some((name) => name.startsWith("x-t3-relay-"))
  ) {
    return undefined;
  }
  const raw = headers["x-forwarded-host"]?.trim();
  if (!raw || !FORWARDED_HOST_PATTERN.test(raw)) {
    return undefined;
  }
  try {
    const parsed = new URL(`${protocol}://${raw}`);
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.hostname.length === 0
    ) {
      return undefined;
    }
    return parsed.host;
  } catch {
    return undefined;
  }
}

/**
 * `HttpServerRequest.toURL` honoring `X-Forwarded-Proto: https` and, ONLY when
 * `trustForwardedHost` is set by a kernel-verified Unix ingress, `X-Forwarded-Host`.
 */
export const requestUrl = (
  request: HttpServerRequest.HttpServerRequest,
  options?: { readonly trustForwardedHost?: boolean },
): Option.Option<URL> => {
  const base = HttpServerRequest.toURL(
    request.headers["x-forwarded-proto"] === "https" && request.protocol !== "https"
      ? request.modify({ protocol: "https" })
      : request,
  );
  if (Option.isNone(base) || options?.trustForwardedHost !== true) {
    return base;
  }
  const resolvedProtocol = base.value.protocol === "https:" ? "https" : "http";
  const forwardedHost = sanitizeForwardedHost(request.headers, resolvedProtocol);
  if (forwardedHost === undefined) {
    return base;
  }
  const relative = `${base.value.pathname}${base.value.search}${base.value.hash}`;
  try {
    return Option.some(
      new URL(
        relative.startsWith("/") ? `.${relative}` : relative,
        `${base.value.protocol}//${forwardedHost}`,
      ),
    );
  } catch {
    return Option.none();
  }
};
