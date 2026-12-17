import { MAX_SNIPPET_CHARS } from "../shared/types.ts";

export interface SanitizedEmailBody {
  plain_snippet: string;
  sanitized_html: string;
  blocked_image_count: number;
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
export function htmlToPlainText(html: string, maxChars = MAX_SNIPPET_CHARS): string {
  const cap = Math.min(Math.max(maxChars, 100), MAX_SNIPPET_CHARS);
  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ")
    .replace(/<(br|p|div|tr|li|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  text = decodeEntities(text)
    .replace(/\u200b|\u200c|\u200d|\ufeff|\u034f|\u00ad/g, "") // zero-width / preheader spacer chars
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
 * Produces XSS-safe HTML with all remote images/trackers rewritten to `data-blocked-src`
 * so previews never fire remote requests unless the user explicitly clicks "Load images".
 */
export function sanitizeHtmlForPreview(rawHtml: string): {
  html: string;
  blockedImageCount: number;
} {
  let blockedImageCount = 0;

  // 1. Strip dangerous / noisy elements completely
  let safe = rawHtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*\/?>/gi, "")
    .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<(link|meta|base|title)\b[^>]*\/?>/gi, "")
    .replace(/<\/?(html|body)\b[^>]*>/gi, "");

  // 2. Strip inline event handlers (onclick=, onload=, etc.)
  safe = safe.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  // 3. Neutralize javascript:/vbscript:/data:text/html URLs in href/src/action
  safe = safe.replace(
    /\s+(href|action|xlink:href)\s*=\s*("|\')?\s*(javascript:|vbscript:|data:text\/html)[^"'\s>]*\2?/gi,
    ' $1="#"'
  );

  // 4. Strip CSS background url(...) remote trackers from inline style attributes
  safe = safe.replace(/url\s*\(\s*(['"]?)\s*https?:\/\/[^)]+\)/gi, () => {
    blockedImageCount++;
    return "none";
  });

  // 5. Rewrite every external <img src="http..."> to data-blocked-src so zero trackers fire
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

    if (/^https?:\/\//i.test(src) || /^\/\//.test(src)) {
      blockedImageCount++;
      const cleanedAttrs = attrs
        .replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, "")
        .replace(/\bsrcset\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
      const safeSrc = escapeHtml(src.startsWith("//") ? `https:${src}` : src);
      return `<img data-blocked-src="${safeSrc}"${cleanedAttrs}>`;
    }

    if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(src)) {
      return `<img${attrs}>`;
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
        res.html || `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeHtml(plain)}</pre>`,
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
