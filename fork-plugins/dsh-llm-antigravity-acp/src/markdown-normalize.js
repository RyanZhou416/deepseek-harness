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
 * relaxing DSH's client-side URL sanitizer.
 * @module dsh-llm-antigravity-acp/markdown-normalize
 */

/** Maximum characters held while waiting for a Markdown link destination to close. */
const MAX_HOLD_CHARS = 4096;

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
 * Rewrite one inline Markdown destination `(file://...)` or `(<file://...>)`,
 * preserving an optional title suffix such as ` "caption"`.
 * @param inside - substring between `(` and `)`.
 * @returns rewritten inner destination, or `undefined` when unchanged.
 */
function rewriteParenDestination(inside) {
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
        if (local === undefined)
            return undefined;
        return `${lead}<${local}>${tail}`;
    }
    // Separate an optional trailing Markdown link title (` "title"`, ` 'title'`, or ` (title)`),
    // while allowing unencoded spaces inside a bare `file://` path when no title follows.
    const titleMatch = /^(.*?)([ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))[ \t]*)$/u.exec(body);
    const uri = titleMatch ? titleMatch[1] : body.trimEnd();
    const tail = titleMatch ? titleMatch[2] : body.slice(uri.length);
    const local = fileUriToLocalPath(uri);
    if (local === undefined)
        return undefined;
    return `${lead}<${local}>${tail}`;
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

        while (i < len) {
            if (this.fence !== undefined) {
                const nl = s.indexOf('\n', i);
                if (nl < 0) {
                    if (!final)
                        break;
                    const line = s.slice(i);
                    out += line;
                    if (this.isClosingFence(line))
                        this.fence = undefined;
                    i = len;
                    this.atLineStart = false;
                    break;
                }
                const line = s.slice(i, nl);
                out += `${line}\n`;
                if (this.isClosingFence(line))
                    this.fence = undefined;
                i = nl + 1;
                this.atLineStart = true;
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
                            out += `${restLine}\n`;
                            i = lineEnd + 1;
                            this.atLineStart = true;
                        }
                        else {
                            out += restLine;
                            i = len;
                            this.atLineStart = false;
                        }
                        continue;
                    }
                }
                if (/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]+(?:<file:\/\/|file:\/\/)/iu.test(restLine)) {
                    if (lineEnd < 0 && !final && restLine.length < MAX_HOLD_CHARS)
                        break;
                    const rewritten = rewriteRefDefinitionLine(restLine);
                    if (lineEnd >= 0) {
                        out += `${rewritten}\n`;
                        i = lineEnd + 1;
                        this.atLineStart = true;
                    }
                    else {
                        out += rewritten;
                        i = len;
                        this.atLineStart = false;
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
                out += s.slice(i, end);
                i = end;
                this.atLineStart = false;
                continue;
            }

            if (this.inlineCodeTicks > 0) {
                out += ch;
                i++;
                this.atLineStart = ch === '\n';
                continue;
            }

            if (ch === ']') {
                if (i + 1 === len) {
                    if (!final)
                        break;
                    out += ch;
                    i++;
                    this.atLineStart = false;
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
                            out += '](';
                            i = destStart;
                            this.atLineStart = false;
                            continue;
                        }
                        const inside = s.slice(destStart, closeIdx);
                        const rewritten = rewriteParenDestination(inside);
                        if (rewritten !== undefined) {
                            out += `](${rewritten})`;
                            i = closeIdx + 1;
                            this.atLineStart = false;
                            continue;
                        }
                    }
                }
            }

            out += ch;
            i++;
            this.atLineStart = ch === '\n';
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
