import { MAX_SNIPPET_CHARS } from "../shared/types.ts";

export interface SanitizedEmailBody {
  plain_snippet: string;
  sanitized_html: string;
  blocked_image_count: number;
}

export interface ReaderEmailBody {
  plain_text: string;
  sanitized_html: string;
  external_image_count: number;
  trackers_blocked: number;
  inline_image_count: number;
  truncated: boolean;
}

const ENTITY_MAP: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

function decodeEntities(input: string): string {
  return input
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/gi, (m) => {
      return ENTITY_MAP[m.toLowerCase()] ?? m;
    })
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff
        ? String.fromCodePoint(n)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff
        ? String.fromCodePoint(n)
        : "";
    });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Strips HTML tags, CSS, scripts, and tracking noise into clean plain text capped at maxChars.
 */
export function htmlToPlainText(
  html: string,
  maxChars = MAX_SNIPPET_CHARS
): string {
  const cap = Math.min(Math.max(maxChars, 100), MAX_SNIPPET_CHARS);
  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/<(br|p|div|tr|li|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  text = decodeEntities(text)
    .replace(/\u200b|\u200c|\u200d|\ufeff|\u034f|\u00ad/g, "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (text.length > cap) {
    return `${text.slice(0, cap - 1).trimEnd()}…`;
  }
  return text;
}

/**
 * Produces preview HTML with remote images rewritten to `data-blocked-src` and active/media/resource
 * elements stripped. Always paired with a strict browser Content-Security-Policy inside the
 * `sandbox=""` iframe so no remote request can fire without explicit user opt-in (F11a).
 */
export function sanitizeHtmlForPreview(rawHtml: string): {
  html: string;
  blockedImageCount: number;
} {
  let blockedImageCount = 0;

  // 1. Strip dangerous, active, stylesheet, and alternate network-bearing elements
  // Loop up to 5 passes to prevent nested-tag reconstruction (e.g., `<met<meta>a>` -> `<meta>`).
  let safe = rawHtml;
  for (let pass = 0; pass < 5; pass++) {
    const prev = safe;
    safe = safe
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "")
      .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "")
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, "")
      .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, "")
      .replace(/<embed\b[^>]*\/?>/gi, "")
      .replace(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi, "")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, "")
      .replace(/<(video|audio)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<(video|audio|source|track|input|link|meta|base|title)\b[^>]*\/?>/gi, "")
      .replace(/<\/?(html|body|picture)\b[^>]*>/gi, "");
    if (safe === prev) break;
  }

  // Normalize HTML parser alias `<image` to `<img`
  safe = safe.replace(/<image\b/gi, "<img");

  // 2. Strip inline event handlers and untrusted resource/placeholder attributes before rewriting
  safe = safe
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+data-blocked-src\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:srcset|poster|background)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, () => {
      blockedImageCount++;
      return "";
    });

  // 3. Neutralize javascript:/vbscript:/data:text/html URLs in href/action/xlink:href
  safe = safe.replace(
    /\s+(href|action|xlink:href)\s*=\s*("|\')?\s*(javascript:|vbscript:|data:text\/html)[^"'\s>]*\2?/gi,
    ' $1="#"'
  );

  // 4. Strip CSS remote url(...) (both http(s):// and protocol-relative //) & image-set()
  safe = safe
    .replace(/url\s*\(\s*(['"]?)\s*(?:https?:)?\/\/[^)]+\)/gi, () => {
      blockedImageCount++;
      return "none";
    })
    .replace(/image-set\s*\([^)]*\)/gi, () => {
      blockedImageCount++;
      return "none";
    });

  // 5. Rewrite every external <img src="http..."> or "//..." to data-blocked-src
  safe = safe.replace(/<img\b([^>]*)>/gi, (_match, attrs: string) => {
    const srcMatch = attrs.match(
      /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
    );
    if (!srcMatch) return "";
    const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "").trim();

    // Drop classic 1x1 tracking pixels silently
    const isTinyPixel =
      /\b(?:width|height)\s*=\s*["']?1(?:px)?["']?/i.test(attrs) &&
      !/\b(?:width|height)\s*=\s*["']?[2-9]\d+/i.test(attrs);
    if (isTinyPixel) {
      blockedImageCount++;
      return "";
    }

    const cleanedAttrs = attrs
      .replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\bsrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

    if (/^https?:\/\//i.test(src) || /^\/\//.test(src)) {
      blockedImageCount++;
      const safeSrc = escapeHtml(src.startsWith("//") ? `https:${src}` : src);
      return `<img data-blocked-src="${safeSrc}"${cleanedAttrs}>`;
    }

    if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(src)) {
      return `<img src="${escapeHtml(src)}"${cleanedAttrs}>`;
    }

    return "";
  });

  // 6. Cap HTML size to keep ephemeral cache lightweight (max 48 KB)
  const MAX_HTML_CHARS = 48_000;
  if (safe.length > MAX_HTML_CHARS) {
    safe = `${safe.slice(0, MAX_HTML_CHARS)}<p><em>[Preview truncated for safety]</em></p>`;
  }

  return {
    html: safe.trim(),
    blockedImageCount,
  };
}

export function sanitizeEmailBody(input: {
  html?: string | null;
  text?: string | null;
  maxChars?: number;
}): SanitizedEmailBody {
  const maxChars = Math.min(
    Math.max(input.maxChars ?? MAX_SNIPPET_CHARS, 100),
    MAX_SNIPPET_CHARS
  );

  const hasHtml = Boolean(input.html && input.html.trim().length > 0);
  const hasText = Boolean(input.text && input.text.trim().length > 0);

  let plain = "";
  if (hasText) {
    plain = input.text!
      .replace(/\u200b|\u200c|\u200d|\ufeff|\u034f/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (plain.length > maxChars) {
      plain = `${plain.slice(0, maxChars - 1).trimEnd()}…`;
    }
  } else if (hasHtml) {
    plain = htmlToPlainText(input.html!, maxChars);
  }

  if (hasHtml) {
    const res = sanitizeHtmlForPreview(input.html!);
    return {
      plain_snippet: plain || "(Empty message body)",
      sanitized_html:
        res.html ||
        `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeHtml(plain)}</pre>`,
      blocked_image_count: res.blockedImageCount,
    };
  }

  const safeText = plain || "(Empty message body)";
  return {
    plain_snippet: safeText,
    sanitized_html: `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeHtml(safeText)}</pre>`,
    blocked_image_count: 0,
  };
}

const KNOWN_TRACKER_URL_RE =
  /(?:\/track\/open\b|\/wf\/open\b|\/api\/v\d+\/email\/open\b|\/open\.gif\b|\/pixel\.gif\b|\/1x1\.gif\b|\/o\/[a-z0-9_-]{12,}|[?&](?:open|pixel)=1\b|mailtrack\.io\/trace|list-manage\.com\/track\/open|sendgrid\.net\/wf\/open|mandrillapp\.com\/track\/open|customeriomail\.com\/e\/o\/|postmarkapp\.com\/o\/|sparkpostmail\.com\/q\/)/i;

function sanitizeCssForReader(rawCss: string): {
  css: string;
  trackersBlocked: number;
} {
  let trackersBlocked = 0;
  let css = rawCss
    .replace(/<!--|-->/g, "")
    .replace(/@import\b[^;]*(?:;|$)/gi, () => {
      trackersBlocked++;
      return "";
    })
    .replace(/url\s*\(\s*(['"]?)\s*(?:https?:|\/\/|javascript:|vbscript:)[^)]*\)/gi, () => {
      trackersBlocked++;
      return "none";
    })
    .replace(/image-set\s*\([^)]*\)/gi, () => {
      trackersBlocked++;
      return "none";
    })
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/-moz-binding\s*:[^;]*(?:;|$)/gi, "")
    .replace(/behavior\s*:[^;]*(?:;|$)/gi, "")
    .replace(/position\s*:\s*fixed\b/gi, "position: relative");

  if (css.length > 40_000) {
    css = css.slice(0, 40_000);
  }
  return { css: css.trim(), trackersBlocked };
}

function isTrackingPixelImg(attrs: string, src: string): boolean {
  if (KNOWN_TRACKER_URL_RE.test(src)) return true;

  // Explicit width/height 0 or 1 without a normal dimension >= 20
  const dimMatches = Array.from(
    attrs.matchAll(/\b(?:width|height)\s*=\s*["']?(\d+)(?:px)?["']?/gi)
  ).map((m) => Number(m[1]));
  if (dimMatches.length > 0 && dimMatches.every((n) => n <= 1)) {
    return true;
  }

  // Inline style width:1px / height:1px / width:0 / display:none / visibility:hidden
  const styleMatch = attrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (styleMatch) {
    const st = styleMatch[1] ?? styleMatch[2] ?? "";
    if (/\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(st)) {
      return true;
    }
    const cssDims = Array.from(
      st.matchAll(/\b(?:width|height)\s*:\s*(\d+(?:\.\d+)?)\s*px\b/gi)
    ).map((m) => Number(m[1]));
    if (cssDims.length > 0 && cssDims.every((n) => n <= 1)) {
      return true;
    }
  }

  return false;
}

/**
 * Full-body HTML sanitizer for Reader & Shuffle views.
 * Keeps safe layout <style> blocks and inline cid: images, strips scripts/active tags and
 * 1x1 tracking pixels, and rewrites external images to `data-blocked-src` so the UI iframe
 * can load real images cleanly when Images ON is enabled (or block them on toggle).
 */
export function sanitizeEmailBodyForReader(input: {
  html?: string | null;
  text?: string | null;
  cidImages?: Map<string, string>;
}): ReaderEmailBody {
  const MAX_READER_TEXT = 24_000;
  const MAX_READER_HTML = 512_000;
  const hasHtml = Boolean(input.html && input.html.trim().length > 0);
  const hasText = Boolean(input.text && input.text.trim().length > 0);

  let plain = "";
  if (hasText) {
    plain = input.text!
      .replace(/\u200b|\u200c|\u200d|\ufeff|\u034f/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (plain.length > MAX_READER_TEXT) {
      plain = `${plain.slice(0, MAX_READER_TEXT - 1).trimEnd()}…`;
    }
  } else if (hasHtml) {
    plain = htmlToPlainText(input.html!, MAX_SNIPPET_CHARS);
  }

  if (!hasHtml) {
    const safeText = plain || "(Empty message body)";
    return {
      plain_text: safeText,
      sanitized_html: `<pre style="white-space:pre-wrap;font-family:inherit;margin:0;line-height:1.65">${escapeHtml(safeText)}</pre>`,
      external_image_count: 0,
      trackers_blocked: 0,
      inline_image_count: 0,
      truncated: false,
    };
  }

  let externalImageCount = 0;
  let trackersBlocked = 0;
  let inlineImageCount = 0;

  // Extract and sanitize safe <style> blocks BEFORE stripping <head>
  const keptStyles: string[] = [];
  let safe = input.html!.replace(
    /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi,
    (_m, cssBody: string) => {
      const cleaned = sanitizeCssForReader(cssBody);
      trackersBlocked += cleaned.trackersBlocked;
      if (cleaned.css) {
        keptStyles.push(`<style>${cleaned.css}</style>`);
      }
      return "";
    }
  );

  // Strip dangerous / active / network-bearing elements (multi-pass)
  for (let pass = 0; pass < 5; pass++) {
    const prev = safe;
    safe = safe
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "")
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, "")
      .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, "")
      .replace(/<embed\b[^>]*\/?>/gi, "")
      .replace(/<form\b[^>]*>[\s\S]*?<\/form\s*>/gi, "")
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, "")
      .replace(/<(video|audio)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .replace(
        /<(video|audio|source|track|input|button|select|textarea|link|meta|base|title)\b[^>]*\/?>/gi,
        ""
      )
      .replace(/<\/?(html|body|picture)\b[^>]*>/gi, "");
    if (safe === prev) break;
  }

  safe = safe.replace(/<image\b/gi, "<img");

  // Strip event handlers, untrusted placeholders, srcset/poster/background
  safe = safe
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+data-blocked-src\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:srcset|poster|background)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, () => {
      trackersBlocked++;
      return "";
    });

  // Neutralize dangerous, relative, or loopback href/action URLs
  const isLoopbackUrl = (u: string) =>
    /^(?:https?:)?\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(
      u
    );
  safe = safe.replace(
    /\s+(href|action|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (_m, attr: string, d1: string | undefined, d2: string | undefined, d3: string | undefined) => {
      const val = (d1 ?? d2 ?? d3 ?? "").trim();
      const allowed =
        (/^https?:\/\//i.test(val) && !isLoopbackUrl(val)) ||
        /^mailto:/i.test(val) ||
        /^#/.test(val);
      return allowed ? ` ${attr}="${escapeHtml(val)}"` : ` ${attr}="#"`;
    }
  );

  // Ensure links open safely in a new tab
  safe = safe.replace(/<a\b([^>]*)>/gi, (_m, attrs: string) => {
    const cleaned = attrs
      .replace(/\s+target\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s+rel\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    return `<a${cleaned} target="_blank" rel="noopener noreferrer">`;
  });

  // Strip inline CSS remote url(...) & image-set()
  safe = safe
    .replace(/url\s*\(\s*(['"]?)\s*(?:https?:)?\/\/[^)]+\)/gi, () => {
      trackersBlocked++;
      return "none";
    })
    .replace(/image-set\s*\([^)]*\)/gi, () => {
      trackersBlocked++;
      return "none";
    });

  // Process <img> tags: drop trackers, resolve cid:, preserve data:image, rewrite external to data-blocked-src
  safe = safe.replace(/<img\b([^>]*)>/gi, (_match, attrs: string) => {
    const srcMatch = attrs.match(
      /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
    );
    if (!srcMatch) return "";
    const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "").trim();

    if (isTrackingPixelImg(attrs, src)) {
      trackersBlocked++;
      return "";
    }

    const cleanedAttrs = attrs
      .replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\bsrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

    if (/^cid:/i.test(src) && input.cidImages) {
      const cidKey = src
        .slice(4)
        .trim()
        .replace(/^<|>$/g, "")
        .toLowerCase();
      const dataUri = input.cidImages.get(cidKey);
      if (dataUri) {
        inlineImageCount++;
        return `<img src="${escapeHtml(dataUri)}"${cleanedAttrs}>`;
      }
      return "";
    }

    if (/^https?:\/\//i.test(src) || /^\/\//.test(src)) {
      const normalized = src.startsWith("//") ? `https:${src}` : src;
      if (isLoopbackUrl(normalized)) return "";
      externalImageCount++;
      return `<img data-blocked-src="${escapeHtml(normalized)}"${cleanedAttrs}>`;
    }

    if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(src)) {
      inlineImageCount++;
      return `<img src="${escapeHtml(src)}"${cleanedAttrs}>`;
    }

    return "";
  });

  const combined = `${keptStyles.join("\n")}\n${safe.trim()}`.trim();
  let truncated = false;
  let finalHtml = combined;
  if (finalHtml.length > MAX_READER_HTML) {
    truncated = true;
    finalHtml = `${finalHtml.slice(0, MAX_READER_HTML)}<p><em>[Long email truncated at 512 KB for reader safety]</em></p>`;
  }

  return {
    plain_text: plain || "(Empty message body)",
    sanitized_html:
      finalHtml ||
      `<pre style="white-space:pre-wrap;font-family:inherit;margin:0;line-height:1.65">${escapeHtml(plain || "(Empty message body)")}</pre>`,
    external_image_count: externalImageCount,
    trackers_blocked: trackersBlocked,
    inline_image_count: inlineImageCount,
    truncated,
  };
}
