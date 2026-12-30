/**
 * Streaming Markdown `file://` URI normalizer for Antigravity ACP text output.
 *
 * Antigravity's built-in instructions emit local links and images using
 * `file:///D:/path/to/file.png` or `file:///D:/path/to/code.ts#L10-L20`, while
 * DeepSeek Harness's Markdown renderer only accepts explicit local paths
 * (`<D:/path/to/file.png>`, `<D:/path/to/code.ts#L10-L20>`) and rejects `file:`
 * URLs for untrusted-markdown safety.
 *
 * Rewriting `file://` targets inside Markdown links, images, and reference
 * definitions (outside fenced code blocks and inline code spans) bridges the
 * two conventions transparently without modifying prompt instructions or
 * relaxing DSH's client-side URL sanitizer. Plain local image links such as
 * `[shot.png](file:///D:/shot.png)` or `[shot.png](<D:/shot.png>)` are also
 * promoted to inline images (`![shot.png](<D:/shot.png>)`) unless they carry
 * a `#fragment` (such as `icon.svg#L10`), so generated images render directly
 * in chat rather than as file-link chips.
 * @module dsh-llm-antigravity-acp/markdown-normalize
 */

/** Maximum characters held while waiting for a Markdown link destination to close. */
const MAX_HOLD_CHARS = 4096;

/** Maximum characters held inside `[label]` while waiting for `]` on the same line. */
const MAX_LINK_LABEL_CHARS = 512;

/** Browser-renderable image extensions eligible for inline `![...]` promotion. */
const INLINE_IMAGE_EXTENSIONS = new Set([
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'avif',
    'bmp',
    'svg',
    'ico',
]);

/**
 * Return whether a normalized local path points to an inline-renderable image
 * file without a `#fragment` or query string.
 * @param localPath - decoded local path without surrounding `<...>`.
 * @returns true when a plain `[label](...)` link should be promoted to `![label](...)`.
 */
export function isInlineImagePath(localPath) {
    if (typeof localPath !== 'string' || localPath.length === 0)
        return false;
    if (localPath.includes('#') || localPath.includes('?'))
        return false;
    const dotIdx = localPath.lastIndexOf('.');
    const slashIdx = Math.max(localPath.lastIndexOf('/'), localPath.lastIndexOf('\\'));
    if (dotIdx <= slashIdx + 1 || dotIdx === localPath.length - 1)
        return false;
    return INLINE_IMAGE_EXTENSIONS.has(localPath.slice(dotIdx + 1).toLowerCase());
}

/**
 * Percent-decode a URI path tolerating unencoded literal `%` characters
 * (for example `100%_done.png`), while still decoding valid UTF-8 `%XX` sequences.
 * @param raw - raw URI path portion.
 * @returns decoded path string.
 */
function safeDecodeUriComponent(raw) {
    try {
        return decodeURIComponent(raw);
    }
    catch {
        return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
            try {
                return decodeURIComponent(seq);
            }
            catch {
                return seq;
            }
        });
    }
}

/**
 * Convert a `file://` URI into a DSH-compatible local path destination, keeping
 * any `#fragment` (such as `#L12-L30`) intact.
 * @param rawUri - raw destination starting with `file://`.
 * @returns decoded local path (with optional fragment), or `undefined` if not a valid local file URI.
 */
export function fileUriToLocalPath(rawUri) {
    if (!/^file:\/\//iu.test(rawUri))
        return undefined;
    const hashIdx = rawUri.indexOf('#');
    const withoutHash = hashIdx >= 0 ? rawUri.slice(0, hashIdx) : rawUri;
    const fragment = hashIdx >= 0 ? rawUri.slice(hashIdx) : '';
    if (withoutHash.includes('?'))
        return undefined;
    const rest = withoutHash.slice('file://'.length);
    let rawPath;
    if (rest.startsWith('/')) {
        rawPath = rest;
    }
    else if (/^localhost\//iu.test(rest)) {
        rawPath = rest.slice('localhost'.length);
    }
    else if (/^[A-Za-z]:[\\/]/u.test(rest)) {
        // Non-standard two-slash Windows URI: file://D:/foo/bar.png -> D:/foo/bar.png
        rawPath = `/${rest}`;
    }
    else {
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0)
            return undefined;
        rawPath = `//${rest}`;
    }
    let decoded = safeDecodeUriComponent(rawPath);
    if (decoded.length === 0 || /[\u0000-\u001f\u007f]/.test(decoded))
        return undefined;
    // Normalize Windows backslashes inside file:// URIs so angle-bracket destinations stay portable.
    if (decoded.includes('\\')) {
        decoded = decoded.replaceAll('\\', '/');
    }
    if (/^\/[A-Za-z]:\//u.test(decoded)) {
        decoded = decoded.slice(1);
    }
    // Escape `<` / `>` if ever present so wrapping in `<...>` cannot break Markdown syntax.
    return `${decoded}${fragment}`.replaceAll('<', '%3C').replaceAll('>', '%3E');
}

/**
 * Validate a non-URI explicit local path (`D:/...`, `D:\...`, or angle-bracketed
 * `</abs/...>`) for inline image promotion without touching web or relative URLs.
 * @param raw - raw destination string.
 * @param wrappedInAngles - true when the destination was enclosed in `<...>`.
 * @returns normalized local path, or `undefined` when not an explicit local path.
 */
function directLocalPath(raw, wrappedInAngles) {
    if (raw.length === 0 || /[\u0000-\u001f\u007f]/.test(raw) || raw.includes('?'))
        return undefined;
    if (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(raw))
        return undefined;
    const isWinAbs = /^[A-Za-z]:[\\/]/u.test(raw);
    const isPosixAbs = wrappedInAngles && raw.startsWith('/');
    if (!isWinAbs && !isPosixAbs)
        return undefined;
    const normalized = raw.includes('\\') ? raw.replaceAll('\\', '/') : raw;
    return normalized.replaceAll('<', '%3C').replaceAll('>', '%3E');
}

/**
 * Parse one inline Markdown destination `(file://...)`, `(<file://...>)`, or an
 * explicit local path, preserving an optional title suffix such as ` "caption"`.
 * @param inside - substring between `(` and `)`.
 * @returns parsed destination with normalized text, local path, and whether the URI changed.
 */
function parseParenDestination(inside) {
    const leadMatch = /^(\s*)(.*)$/su.exec(inside);
    const lead = leadMatch ? leadMatch[1] : '';
    const body = leadMatch ? leadMatch[2] : inside;
    if (body.length === 0)
        return undefined;
    if (body.startsWith('<')) {
        const closeAngle = body.indexOf('>');
        if (closeAngle < 0)
            return undefined;
        const uri = body.slice(1, closeAngle);
        const tail = body.slice(closeAngle + 1);
        const local = fileUriToLocalPath(uri);
        if (local !== undefined) {
            return { rewritten: `${lead}<${local}>${tail}`, localPath: local, changed: true };
        }
        const direct = directLocalPath(uri, true);
        if (direct !== undefined) {
            return { rewritten: `${lead}<${direct}>${tail}`, localPath: direct, changed: false };
        }
        return undefined;
    }
    // Separate an optional trailing Markdown link title (` "title"`, ` 'title'`, or ` (title)`),
    // while allowing unencoded spaces inside a bare local path when no title follows.
    const titleMatch = /^(.*?)([ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*)$/u.exec(body);
    const uri = titleMatch ? titleMatch[1] : body.trimEnd();
    const tail = titleMatch ? titleMatch[2] : body.slice(uri.length);
    const local = fileUriToLocalPath(uri);
    if (local !== undefined) {
        return { rewritten: `${lead}<${local}>${tail}`, localPath: local, changed: true };
    }
    const direct = directLocalPath(uri, false);
    if (direct !== undefined) {
        return { rewritten: `${lead}<${direct}>${tail}`, localPath: direct, changed: false };
    }
    return undefined;
}

/**
 * Check whether a streamed destination prefix after `(` can still turn into a
 * `file://` URI, angle-bracketed local path, or Windows drive-letter path.
 * @param prefixTrim - destination suffix with leading horizontal whitespace stripped.
 * @returns true when the normalizer should wait for the closing `)`.
 */
function isPossibleLocalDestPrefix(prefixTrim) {
    if (prefixTrim.length === 0)
        return true;
    if (prefixTrim.startsWith('<'))
        return true;
    if (prefixTrim.length < 7 && 'file://'.startsWith(prefixTrim.toLowerCase()))
        return true;
    if (/^file:\/\//iu.test(prefixTrim))
        return true;
    if (prefixTrim.length === 1 && /^[A-Za-z]$/u.test(prefixTrim))
        return true;
    if (prefixTrim.length === 2 && /^[A-Za-z]:$/u.test(prefixTrim))
        return true;
    return /^[A-Za-z]:[\\/]/u.test(prefixTrim);
}

/**
 * Scan a single-line `[label]` starting at `openIdx` while respecting escaped
 * characters and balanced inline backtick spans. Nested `[` aborts so outer
 * wrappers such as `[![img](...)](...)` never get a duplicate `!`.
 * @param s - active stream buffer.
 * @param openIdx - index of `[`.
 * @returns `'found'` with closing `]` index, `'incomplete'` while streaming, or `'abort'`.
 */
function scanLinkLabel(s, openIdx) {
    const limit = Math.min(s.length, openIdx + MAX_LINK_LABEL_CHARS);
    for (let j = openIdx + 1; j < limit; j++) {
        const ch = s[j];
        if (ch === '\n' || ch === '\r' || ch === '[')
            return { status: 'abort' };
        if (ch === '\\') {
            if (j + 1 >= s.length)
                return { status: 'incomplete' };
            if (s[j + 1] === '\n' || s[j + 1] === '\r')
                return { status: 'abort' };
            j++;
            continue;
        }
        if (ch === '`') {
            let tickEnd = j + 1;
            while (tickEnd < s.length && s[tickEnd] === '`')
                tickEnd++;
            if (tickEnd === s.length)
                return { status: 'incomplete' };
            const ticks = tickEnd - j;
            let k = tickEnd;
            let closed = false;
            while (k < limit) {
                if (s[k] === '\n' || s[k] === '\r')
                    return { status: 'abort' };
                if (s[k] === '`') {
                    let runEnd = k + 1;
                    while (runEnd < s.length && s[runEnd] === '`')
                        runEnd++;
                    if (runEnd === s.length && runEnd - k < ticks)
                        return { status: 'incomplete' };
                    if (runEnd - k === ticks) {
                        j = runEnd - 1;
                        closed = true;
                        break;
                    }
                    k = runEnd;
                    continue;
                }
                k++;
            }
            if (!closed) {
                return k >= openIdx + MAX_LINK_LABEL_CHARS
                    ? { status: 'abort' }
                    : { status: 'incomplete' };
            }
            continue;
        }
        if (ch === ']')
            return { status: 'found', closeBracket: j };
    }
    return s.length - openIdx >= MAX_LINK_LABEL_CHARS
        ? { status: 'abort' }
        : { status: 'incomplete' };
}

/**
 * Rewrite a reference link definition line `[id]: file://...` or `[id]: <file://...>`.
 * @param line - one line without trailing newline.
 * @returns rewritten line.
 */
function rewriteRefDefinitionLine(line) {
    const match = /^([ \t]{0,3}\[[^\]\n]+\]:[ \t]+)(<file:\/\/[^>\n]+>|file:\/\/[^\s\n]+)(.*)$/iu.exec(line);
    if (match === null)
        return line;
    const [, prefix, target, tail] = match;
    const rawUri = target.startsWith('<') && target.endsWith('>') ? target.slice(1, -1) : target;
    const local = fileUriToLocalPath(rawUri);
    if (local === undefined)
        return line;
    return `${prefix}<${local}>${tail}`;
}

/**
 * Incremental streaming rewriter that converts Markdown `file://` links, images,
 * and reference definitions to DSH local-path destinations outside code spans
 * and fenced code blocks.
 */
export class MarkdownFileUriNormalizer {
    buffer = '';
    atLineStart = true;
    prevChar = '';
    fence;
    inlineCodeTicks = 0;

    /**
     * Push a streamed text delta and return the safe-to-emit normalized prefix.
     * @param chunk - incoming text delta.
     * @returns normalized text ready for immediate emission.
     */
    push(chunk) {
        if (typeof chunk !== 'string' || chunk.length === 0)
            return '';
        this.buffer += chunk;
        return this.drain(false);
    }

    /**
     * Flush all remaining buffered text at the end of a text block or step.
     * @returns remaining normalized text.
     */
    flush() {
        if (this.buffer.length === 0)
            return '';
        return this.drain(true);
    }

    drain(final) {
        let out = '';
        const s = this.buffer;
        let i = 0;
        const len = s.length;
        const emit = (chunk) => {
            if (chunk.length === 0)
                return;
            out += chunk;
            const last = chunk[chunk.length - 1];
            this.prevChar = last;
            this.atLineStart = last === '\n';
        };

        while (i < len) {
            if (this.fence !== undefined) {
                const nl = s.indexOf('\n', i);
                if (nl < 0) {
                    if (!final)
                        break;
                    const line = s.slice(i);
                    emit(line);
                    if (this.isClosingFence(line))
                        this.fence = undefined;
                    i = len;
                    break;
                }
                const line = s.slice(i, nl);
                emit(`${line}\n`);
                if (this.isClosingFence(line))
                    this.fence = undefined;
                i = nl + 1;
                continue;
            }

            if (this.atLineStart && this.inlineCodeTicks === 0) {
                const lineEnd = s.indexOf('\n', i);
                const restLine = lineEnd >= 0 ? s.slice(i, lineEnd) : s.slice(i);
                const maybeFence = /^[ \t]{0,3}(?:`+|~+)$/u.test(restLine) || /^[ \t]{0,3}(?:`{3,}|~{3,})/u.test(restLine);
                const maybeRefDef = /^[ \t]{0,3}\[/u.test(restLine);
                if (lineEnd < 0 && !final && (maybeFence || maybeRefDef) && restLine.length < MAX_HOLD_CHARS) {
                    if (maybeFence) {
                        break;
                    }
                    // Only keep holding a `[` line if it can still be `[ref]: file://...`:
                    // unclosed `]`, ends right at `]`, or immediately followed by `:`.
                    const closeBracket = restLine.indexOf(']');
                    if (closeBracket < 0 || closeBracket === restLine.length - 1 || restLine[closeBracket + 1] === ':') {
                        break;
                    }
                }
                const fenceOpen = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/u.exec(restLine);
                if (fenceOpen !== null) {
                    const marker = fenceOpen[1];
                    const info = fenceOpen[2];
                    if (marker[0] === '~' || !info.includes('`')) {
                        this.fence = { char: marker[0], len: marker.length };
                        if (lineEnd >= 0) {
                            emit(`${restLine}\n`);
                            i = lineEnd + 1;
                        }
                        else {
                            emit(restLine);
                            i = len;
                        }
                        continue;
                    }
                }
                if (/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]+(?:<file:\/\/|file:\/\/)/iu.test(restLine)) {
                    if (lineEnd < 0 && !final && restLine.length < MAX_HOLD_CHARS)
                        break;
                    const rewritten = rewriteRefDefinitionLine(restLine);
                    if (lineEnd >= 0) {
                        emit(`${rewritten}\n`);
                        i = lineEnd + 1;
                    }
                    else {
                        emit(rewritten);
                        i = len;
                    }
                    continue;
                }
            }

            const ch = s[i];

            if (ch === '`') {
                let end = i + 1;
                while (end < len && s[end] === '`')
                    end++;
                if (end === len && !final && end - i < 64)
                    break;
                const runLen = end - i;
                if (this.inlineCodeTicks === 0)
                    this.inlineCodeTicks = runLen;
                else if (this.inlineCodeTicks === runLen)
                    this.inlineCodeTicks = 0;
                emit(s.slice(i, end));
                i = end;
                continue;
            }

            if (this.inlineCodeTicks > 0) {
                if (ch === '\n' && this.atLineStart)
                    this.inlineCodeTicks = 0;
                emit(ch);
                i++;
                continue;
            }

            if (ch === '[' && this.prevChar !== '!' && this.prevChar !== '\\') {
                const scan = scanLinkLabel(s, i);
                if (scan.status === 'incomplete') {
                    if (!final)
                        break;
                }
                else if (scan.status === 'found') {
                    const closeBracket = scan.closeBracket;
                    if (closeBracket + 1 === len) {
                        if (!final && len - i < MAX_HOLD_CHARS)
                            break;
                    }
                    else if (s[closeBracket + 1] === '(') {
                        const destStart = closeBracket + 2;
                        const tail = s.slice(destStart);
                        const prefixTrim = tail.replace(/^[ \t]+/, '');
                        if (prefixTrim.length === 0) {
                            if (!final && tail.length < 32)
                                break;
                        }
                        else if (isPossibleLocalDestPrefix(prefixTrim)) {
                            const closeIdx = findClosingParen(s, destStart);
                            if (closeIdx < 0) {
                                const nlIdx = s.indexOf('\n', destStart);
                                if (!final && nlIdx < 0 && len - i < MAX_HOLD_CHARS)
                                    break;
                                emit(s.slice(i, destStart));
                                i = destStart;
                                continue;
                            }
                            const inside = s.slice(destStart, closeIdx);
                            const parsed = parseParenDestination(inside);
                            if (parsed !== undefined) {
                                const promoteImage = isInlineImagePath(parsed.localPath);
                                if (promoteImage) {
                                    emit(`!${s.slice(i, closeBracket + 1)}(${parsed.rewritten})`);
                                    i = closeIdx + 1;
                                    continue;
                                }
                                if (parsed.changed) {
                                    emit(`${s.slice(i, closeBracket + 1)}(${parsed.rewritten})`);
                                    i = closeIdx + 1;
                                    continue;
                                }
                            }
                            emit(s.slice(i, closeIdx + 1));
                            i = closeIdx + 1;
                            continue;
                        }
                        emit(s.slice(i, destStart));
                        i = destStart;
                        continue;
                    }
                    else {
                        emit(s.slice(i, closeBracket + 1));
                        i = closeBracket + 1;
                        continue;
                    }
                }
            }

            if (ch === ']') {
                if (i + 1 === len) {
                    if (!final)
                        break;
                    emit(ch);
                    i++;
                    continue;
                }
                if (s[i + 1] === '(') {
                    const destStart = i + 2;
                    const tail = s.slice(destStart);
                    const prefixTrim = tail.replace(/^[ \t]+/, '');
                    const candidate = prefixTrim.startsWith('<') ? prefixTrim.slice(1) : prefixTrim;
                    if (candidate.length === 0) {
                        if (!final && tail.length < 32)
                            break;
                    }
                    else if (candidate.length < 7) {
                        if ('file://'.startsWith(candidate.toLowerCase())) {
                            if (!final)
                                break;
                        }
                    }
                    else if (/^file:\/\//iu.test(candidate)) {
                        const closeIdx = findClosingParen(s, destStart);
                        if (closeIdx < 0) {
                            const nlIdx = s.indexOf('\n', destStart);
                            if (!final && nlIdx < 0 && len - i < MAX_HOLD_CHARS)
                                break;
                            emit('](');
                            i = destStart;
                            continue;
                        }
                        const inside = s.slice(destStart, closeIdx);
                        const parsed = parseParenDestination(inside);
                        if (parsed !== undefined && parsed.changed) {
                            emit(`](${parsed.rewritten})`);
                            i = closeIdx + 1;
                            continue;
                        }
                    }
                }
            }

            emit(ch);
            i++;
        }

        this.buffer = s.slice(i);
        return out;
    }

    isClosingFence(line) {
        if (this.fence === undefined)
            return false;
        const re = this.fence.char === '`'
            ? new RegExp(`^[ \\t]{0,3}\`{${this.fence.len},}[ \\t]*\\r?$`)
            : new RegExp(`^[ \\t]{0,3}~{${this.fence.len},}[ \\t]*\\r?$`);
        return re.test(line);
    }
}

function findClosingParen(s, start) {
    let i = start;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t'))
        i++;
    const angleStart = i;
    let inAngle = false;
    let depth = 0;
    for (; i < s.length; i++) {
        const ch = s[i];
        if (ch === '\n' || ch === '\r')
            return -1;
        if (ch === '\\' && i + 1 < s.length) {
            i++;
            continue;
        }
        if (inAngle) {
            if (ch === '>')
                inAngle = false;
            continue;
        }
        if (ch === '<' && depth === 0 && i === angleStart) {
            inAngle = true;
            continue;
        }
        if (ch === '(') {
            depth++;
            continue;
        }
        if (ch === ')') {
            if (depth === 0)
                return i;
            depth--;
        }
    }
    return -1;
}

/**
 * One-shot helper for normalizing Markdown `file://` URIs in a complete string.
 * @param text - Markdown text.
 * @returns normalized Markdown text.
 */
export function normalizeMarkdownFileUris(text) {
    const normalizer = new MarkdownFileUriNormalizer();
    return normalizer.push(text) + normalizer.flush();
}
