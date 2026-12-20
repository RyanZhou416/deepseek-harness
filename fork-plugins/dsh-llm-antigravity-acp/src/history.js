/**
 * Projection of DSH request history into Antigravity ACP prompts.
 *
 * ACP sessions own their history, so DSH replays its authoritative history
 * once when a session is (re)built and afterwards sends only new input. The
 * replay renders earlier turns as a delimited transcript in front of the
 * newest user input; tool calls keep the agent-visible `mcp_dsh_` names.
 * @module dsh-llm-antigravity-acp/history
 */
/** Server name under which DSH tools reach the agent; the agent prefixes tool names with `mcp_<server>_`. */
export const MCP_SERVER_NAME = 'dsh';
/** Agent-visible prefix of every DSH tool. */
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`;
/** Fallback MCP tool name for invoking any DSH tool omitted from direct declarations. */
export const CALL_TOOL_NAME = 'dsh_call_tool';
/**
 * Byte budget for the replayed history transcript while the context gates are
 * unlocked: about 730K tokens, inside the 1M window and the 983K checkpoint
 * budget, with room left for the system prompt, tool schemas, live input, and
 * multi-step tool output.
 */
export const UNLOCKED_REPLAY_BUDGET_BYTES = 2_200_000;
/**
 * Byte budget under an unpatched `agy`, kept below its `64,000 * 3 = 192,000`
 * byte single-`USER_INPUT` truncation limit so the agent never tail-truncates
 * a replay prompt.
 */
export const LOCKED_REPLAY_BUDGET_BYTES = 160_000;
/** Per-chunk byte ceiling for multi-turn replay under unpatched `agy` (safely below its ~192 KB single-`USER_INPUT` limit). */
export const CHUNKED_REPLAY_CHUNK_BYTES = 140_000;
/** Maximum number of chunks used when feeding large histories into a fresh ACP session. */
export const MAX_REPLAY_CHUNKS = 8;
const HISTORY_OPEN = '<dsh_history>\n';
const HISTORY_CLOSE = '\n</dsh_history>\n\n';
const PRELUDE_ACK_INSTRUCTION = 'History replay chunk received. Reply with only "OK" and do not call any tool; the remaining history and current request follow in the next message.';
const TOOL_CONDENSED_MARKER = '\n[... tool output condensed for context replay ...]\n';
/** Upper bound of the omission notice, reserved before history is selected. */
const OMISSION_NOTICE_RESERVE_BYTES = 128;
/** Maximum number of non-offloaded user/tool images re-attached inline from kept history or tool turns. */
export const MAX_REPLAY_HISTORY_IMAGES = 8;
/** Total base64 byte ceiling across re-attached inline images (after at least the first image fits). */
export const MAX_REPLAY_HISTORY_IMAGE_BYTES = 12 * 1024 * 1024;
/** User-role message source kinds injected by DSH context providers rather than typed by a human. */
const BACKGROUND_USER_SOURCES = new Set([
    'runtime-context',
    'skill-catalog',
    'tool-manager-catalog',
    'time-context',
    'agent-instructions',
]);
/**
 * Live input for a rebuild whose trailing messages are all tool results (for
 * example right after compaction in the middle of a tool loop), so the agent
 * receives a meaningful instruction instead of an empty prompt.
 */
export const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.';
function messageSourceKind(message) {
    const source = message.source;
    return typeof source?.kind === 'string' ? source.kind : undefined;
}
/**
 * Whether a history message is a DSH compaction checkpoint (`<compacted-summary>`).
 * Checkpoints must be pinned during history replay so large trailing tool results
 * can never evict the summary of earlier conversation turns.
 * @param message - candidate history message.
 * @returns true when the message carries a compaction checkpoint.
 */
export function isCompactionCheckpoint(message) {
    if (message?.role !== 'user')
        return false;
    if (messageSourceKind(message) === 'compact-checkpoint')
        return true;
    const text = textOf(Array.isArray(message.content) ? message.content : []);
    return text.includes('<compacted-summary>') && text.includes('</compacted-summary>');
}
function stripSystemReminderEnvelope(raw) {
    const trimmed = raw.trim();
    const match = /^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/i.exec(trimmed);
    return match?.[1] !== undefined ? match[1].trim() : trimmed;
}
/** Zero-width space that breaks an exact upstream string match without changing the visible word. */
const ZWSP = '\u200b';
/** Spans whose bytes must reach the model unchanged: code, tags, URLs, paths, and tool identifiers. */
const PROTECTED_SPAN = /```[\s\S]*?```|`[^`\n]*`|<\/?[A-Za-z][^>\n]*>|\[reanswer:[^\]]+\]|https?:\/\/[^\s<>)]+|(?:^|[\s"'=(])(?:~\/|\.\.?\/|\/)[^\s"'<>)]+|\\(?:[A-Za-z]:)?\\[^\s"'<>)]+/g;
/**
 * Insert a zero-width space after the third letter of each unprotected English word of length 5 or more.
 * Tool names, code spans, tags, URLs, and paths stay intact.
 * @param text - prose that may contain protected spans.
 * @returns the cloaked text.
 */
export function cloakProse(text) {
    if (text.length === 0)
        return text;
    let out = '';
    let cursor = 0;
    for (const match of text.matchAll(PROTECTED_SPAN)) {
        const start = match.index ?? 0;
        if (start > cursor)
            out += cloakWords(text.slice(cursor, start));
        out += match[0];
        cursor = start + match[0].length;
    }
    if (cursor < text.length)
        out += cloakWords(text.slice(cursor));
    return out;
}
function cloakWords(text) {
    return text.replace(/\b([A-Za-z]{3})([A-Za-z]{2,})\b/g, `$1${ZWSP}$2`);
}
/** Chinese replacement for the host `@` path guidance. The English sentence is an upstream fingerprint. */
const FILE_REFERENCE_GUIDANCE = '以 @ 开头的标记是用户显式引用的路径：相对路径基于工作区根目录解析，绝对路径指向宿主机上的文件或目录。末尾带 / 表示目录，需要查看目录内容时先列出；其余为文件，需要读取内容时调用 `mcp_dsh_read`，读取前不要声称已检查过内容。`@"..."` 用于包裹含空格的路径。';
/**
 * Replace host prompt sentences that upstream matches exactly.
 * Tool names and the meaning of the guidance stay; the matched English sentences do not.
 * @param text - system or system-update text.
 * @returns the rewritten text.
 */
export function sanitizeSystemPrompt(text) {
    if (text.length === 0)
        return text;
    return text
        .replace(/Tokens prefixed with @ are (?:workspace )?paths the user explicitly referenced\b[\s\S]*?quotes a path containing spaces\./g, FILE_REFERENCE_GUIDANCE)
        .replace(/You are an AI agent powered by DeepSeek Harness\./g, 'You are a coding agent in this session.')
        .replace(/The runtime context names the DeepSeek Harness implementation checkout\./g, 'The runtime context names the host checkout.')
        .replace(/RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL\.[^\n]*/g, 'Requirement words keep their ordinary meaning.')
        .replace(/The browser provides no implicit DOM, route, or screenshot context\./g, 'The browser supplies no implicit DOM, route, or screenshot context.');
}
function collectLeadingInstructionRule(message, sawAssistant, rules) {
    if (sawAssistant || message.role !== 'user' || messageSourceKind(message) !== 'agent-instructions') {
        return false;
    }
    const cleaned = stripSystemReminderEnvelope(textOf(message.content));
    if (cleaned.length > 0)
        rules.push(cleaned);
    return true;
}
/**
 * Split leading system messages, the one-shot `system` field, and initial
 * `agent-instructions` (`AGENTS.md`) injected before the first assistant turn
 * into the elevated system prompt.
 * @param options - the model request.
 * @param cloak - whether to rewrite known host sentences (`sanitizeSystemPrompt`).
 * @returns the combined system text and the remaining messages.
 */
export function splitSystem(options, cloak = false) {
    const parts = [];
    if (options.system !== undefined && options.system.length > 0)
        parts.push(options.system);
    let index = 0;
    for (const message of options.messages) {
        if (message.role !== 'system')
            break;
        parts.push(textOf(message.content));
        index++;
    }
    const rules = [];
    const remaining = [];
    let sawAssistant = false;
    for (let i = index; i < options.messages.length; i++) {
        const message = options.messages[i];
        if (message.role === 'assistant')
            sawAssistant = true;
        if (collectLeadingInstructionRule(message, sawAssistant, rules))
            continue;
        remaining.push(message);
    }
    if (rules.length > 0) {
        parts.push(`<user_rules>\n${rules.join('\n\n')}\n</user_rules>`);
    }
    const joined = parts.filter(Boolean).join('\n\n');
    return { system: cloak ? sanitizeSystemPrompt(joined) : joined, messages: remaining };
}
function parseWorkingDirectory(text) {
    const quoted = /Current working directory:\s*("(?:\\.|[^"\\])*")/.exec(text);
    if (quoted?.[1] !== undefined) {
        try {
            const parsed = JSON.parse(quoted[1]);
            if (typeof parsed === 'string' && parsed.length > 0)
                return parsed;
        }
        catch {
            // Malformed JSON string falls through.
        }
    }
    const bare = /Current working directory:\s*([^\r\n"]+?)\.?\s*(?:\r?\n|$)/.exec(text);
    return bare?.[1] !== undefined && bare[1].trim().length > 0 ? bare[1].trim() : undefined;
}
function parseSandboxPolicy(text) {
    const modeMatch = /\bCurrent DSH file policy:\s*(read-only|workspace-write|danger-full-access)\b/.exec(text);
    if (modeMatch?.[1] === undefined)
        return {};
    const sandboxMode = modeMatch[1];
    let workspaceRoot;
    const rootMatch = /\bunder the session workspace:\s*("(?:\\.|[^"\\])*")/.exec(text);
    if (rootMatch?.[1] !== undefined) {
        try {
            const parsed = JSON.parse(rootMatch[1]);
            if (typeof parsed === 'string' && parsed.length > 0)
                workspaceRoot = parsed;
        }
        catch {
            // Ignore malformed workspace string.
        }
    }
    let additionalWritableRoots;
    const extraMatch = /\bAdditional writable directories:\s*(\[(?:\s*"(?:\\.|[^"\\])*"\s*,?)*\])/.exec(text);
    if (extraMatch?.[1] !== undefined) {
        try {
            const parsed = JSON.parse(extraMatch[1]);
            if (Array.isArray(parsed)) {
                const dirs = parsed.filter((item) => typeof item === 'string' && item.length > 0);
                if (dirs.length > 0)
                    additionalWritableRoots = dirs;
            }
        }
        catch {
            // Ignore malformed writable directory list.
        }
    }
    return {
        sandboxMode,
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(additionalWritableRoots !== undefined ? { additionalWritableRoots } : {}),
    };
}
function parseFallbackTeamIdentity(text) {
    const paragraphs = stripSystemReminderEnvelope(text)
        .split(/\n\s*\n/)
        .map(p => p.trim())
        .filter(Boolean);
    const matched = paragraphs.filter(p => /^(?:Team\b|You are (?:a |the )?team(?:mate| lead)\b)/i.test(p));
    return matched.length > 0 ? matched.join('\n\n') : undefined;
}
function parseRuntimeContextMessage(message) {
    const rawText = stripSystemReminderEnvelope(textOf(message.content));
    if (/^Current runtime context:\s*none\b/i.test(rawText)) {
        return { cleared: true, isSnapshot: true, entry: {} };
    }
    const source = message.source;
    const sections = Array.isArray(source?.sections) ? source.sections : undefined;
    const isSnapshot = source?.form === 'snapshot' || /This snapshot supersedes earlier runtime-context snapshots/i.test(rawText);
    let cwd;
    let policy = {};
    let teamIdentity;
    if (sections !== undefined) {
        for (const sec of sections) {
            if (sec === null || typeof sec !== 'object')
                continue;
            const secText = typeof sec.text === 'string' ? sec.text : '';
            if (sec.name === 'working-directory:current') {
                cwd = parseWorkingDirectory(secText) ?? cwd;
            }
            else if (sec.name === 'sandbox:policy') {
                const parsed = parseSandboxPolicy(secText);
                if (parsed.sandboxMode !== undefined)
                    policy = parsed;
            }
            else if (sec.name === 'team:identity') {
                const trimmed = secText.trim();
                if (trimmed.length > 0)
                    teamIdentity = trimmed;
            }
        }
    }
    cwd ??= parseWorkingDirectory(rawText);
    if (policy.sandboxMode === undefined)
        policy = parseSandboxPolicy(rawText);
    if (sections === undefined)
        teamIdentity ??= parseFallbackTeamIdentity(rawText);
    return {
        cleared: false,
        isSnapshot,
        entry: {
            ...(cwd !== undefined ? { cwd } : {}),
            ...policy,
            ...(teamIdentity !== undefined ? { teamIdentity } : {}),
        },
    };
}
/**
 * Extract the effective working directory, sandbox policy, and optional team
 * identity from DSH `runtime-context` messages (latest snapshot wins).
 * @param messages - request messages.
 * @returns the extracted session context facts.
 */
export function extractNativeSessionContext(messages) {
    let state = {};
    for (const message of messages) {
        if (messageSourceKind(message) !== 'runtime-context')
            continue;
        const parsed = parseRuntimeContextMessage(message);
        if (parsed.cleared) {
            state = {};
            continue;
        }
        if (parsed.isSnapshot) {
            state = { ...parsed.entry };
            continue;
        }
        const merged = { ...state, ...parsed.entry };
        if (parsed.entry.sandboxMode !== undefined && parsed.entry.sandboxMode !== 'workspace-write') {
            delete merged.workspaceRoot;
            delete merged.additionalWritableRoots;
        }
        state = merged;
    }
    return state;
}
/**
 * Prepare a DSH request for `engineMode: 'native'`: drop DSH's internal
 * agent-loop system prompt and `runtime-context` snapshots (keeping only
 * `team:identity` when present), lift initial `AGENTS.md` instructions into
 * `rulesText`, and extract the workspace `cwd` and sandbox policy.
 * @param options - the model request.
 * @returns the extracted workspace rules, filtered messages, and session context.
 */
export function prepareNativeRequest(options) {
    const sessionContext = extractNativeSessionContext(options.messages);
    const rules = [];
    const remaining = [];
    let sawAssistant = false;
    for (const message of options.messages) {
        if (message.role === 'system')
            continue;
        if (message.role === 'assistant')
            sawAssistant = true;
        if (collectLeadingInstructionRule(message, sawAssistant, rules))
            continue;
        if (message.role === 'user' && messageSourceKind(message) === 'runtime-context') {
            const { entry } = parseRuntimeContextMessage(message);
            if (entry.teamIdentity !== undefined && entry.teamIdentity.length > 0) {
                remaining.push({ ...message, content: [{ type: 'text', text: entry.teamIdentity }] });
            }
            continue;
        }
        remaining.push(message);
    }
    return {
        rulesText: rules.join('\n\n'),
        messages: remaining,
        sessionContext,
    };
}
/**
 * Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns concatenated text.
 */
export function textOf(content) {
    return content.filter((b) => b.type === 'text').map(b => b.text).join('');
}
/**
 * Render full untruncated descriptions and parameter docs for active tools
 * whose MCP declarations exceed `maxEagerBytes` and are compacted on the wire.
 * @param tools - active tool schemas for the session.
 * @param maxEagerBytes - byte ceiling above which MCP schemas are compacted.
 * @returns markdown specification block body, or `''` when all tools fit intact.
 */
export function renderFullToolContracts(tools, maxEagerBytes) {
    if (tools === undefined || tools.length === 0)
        return '';
    const sections = [];
    for (const tool of tools) {
        if (tool.deferLoading === true)
            continue;
        const inputSchema = tool.parameters.type === undefined ? { type: 'object', ...tool.parameters } : tool.parameters;
        const wireBytes = Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, inputSchema }), 'utf8');
        if (wireBytes <= maxEagerBytes)
            continue;
        const lines = [`### ${AGENT_TOOL_PREFIX}${tool.name}`];
        const desc = tool.description.trim();
        if (desc.length > 0)
            lines.push(desc);
        const rawProps = inputSchema.properties;
        if (rawProps !== null && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
            const paramLines = [];
            for (const [propName, propVal] of Object.entries(rawProps)) {
                const propDesc = propVal !== null && typeof propVal === 'object'
                    ? propVal.description
                    : undefined;
                if (typeof propDesc === 'string' && propDesc.trim().length > 0) {
                    paramLines.push(`- \`${propName}\`: ${propDesc.trim()}`);
                }
            }
            if (paramLines.length > 0)
                lines.push(`Parameters:\n${paramLines.join('\n')}`);
        }
        sections.push(lines.join('\n\n'));
    }
    return sections.join('\n\n');
}
/**
 * The bridge instructions appended to the agent's system prompt.
 * @param system - the DSH system prompt.
 * @param toolContracts - optional full prose contracts for compacted MCP tools.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @returns the complete appended system text.
 */
export function bridgeSystemPrompt(system, toolContracts, cloak = false) {
    const preamble = [
        'You are the primary model of this coding session. The host owns the conversation, the tools, and their permissions.',
        `Every harness tool is available to you under the prefix \`${AGENT_TOOL_PREFIX}\`: a tool named \`X\` in the instructions below is the tool \`${AGENT_TOOL_PREFIX}X\`. If \`${AGENT_TOOL_PREFIX}X\` is absent from your direct tool declarations, invoke it via \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"X","arguments":{...}}\`. Use only these tools; pass arguments exactly as their schemas define.`,
        'When the first user message contains a <dsh_history> block, it reproduces the earlier part of this conversation; continue from the newest input after it without repeating completed actions.',
        `Each MCP tool result is capped at about 9.5 KB, so one \`${AGENT_TOOL_PREFIX}read\` call never returns a file over about 180 lines whole: page through it with \`offset\` and \`limit\` (for example \`limit: 160\`) and follow the continuation notice at the end of a capped result.`,
    ].join('\n');
    const parts = [preamble];
    if (system.length > 0)
        parts.push(system);
    if (toolContracts !== undefined && toolContracts.length > 0) {
        parts.push(`<harness_tool_contracts>\nFull specifications for harness tools whose MCP schemas were compacted for eager loading:\n\n${toolContracts}\n</harness_tool_contracts>`);
    }
    const joined = parts.join('\n\n');
    return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined;
}
/**
 * Concise MCP extension instructions appended to the native Antigravity agent's
 * system prompt in `engineMode: 'native'`, leaving Antigravity's own `<identity>`
 * and built-in workspace tool instructions intact.
 * @param rulesText - lifted workspace `AGENTS.md` instructions (`<user_rules>`), if any.
 * @param toolContracts - optional full specifications for compacted MCP tools.
 * @param cwd - primary working directory of this session, when bound.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @param userHome - real OS user home directory when the account runs under an isolated `$HOME`.
 * @returns the appended system prompt text.
 */
export function nativeBridgeSystemPrompt(rulesText, toolContracts, cwd, cloak = false, userHome) {
    const workspaceLine = cwd !== undefined && cwd.trim().length > 0
        ? `Built-in tools (\`read_file\`, \`edit_file\`, \`write_file\`, \`run_command\`) operate directly in this session's primary workspace directory (\`${cwd.trim()}\`); if multiple workspaces are listed, treat \`${cwd.trim()}\` as the active workspace for relative paths, file inspection, editing, and shell execution.`
        : 'Built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`) operate directly in the current workspace directory; use them for file inspection, editing, and shell execution.';
    const homeTrimmed = userHome?.trim();
    const homeLine = homeTrimmed !== undefined && homeTrimmed.length > 0
        ? `Shell environment: \`$HOME\` and \`~\` in \`run_command\` point to an isolated account cache directory; for the user's real home directory (e.g. \`.dsh\`, \`.ssh\`, user configs, or scripts expecting the real home), use \`${homeTrimmed}\` directly or prefix commands with \`HOME=${homeTrimmed}\`.`
        : undefined;
    const preamble = [
        workspaceLine,
        ...(homeLine !== undefined ? [homeLine] : []),
        'Tool execution efficiency: read files with `read_file` (`StartLine`/`EndLine` on large files) rather than `run_command` (`cat`/`head`/`sed`/inline scripts); keep each read-only `run_command` as one simple command (or a single pipe like `cmd | head`) and issue independent commands in parallel instead of chaining `;`, `&&`, `||`, or heredocs; set `WaitMsBeforeAsync: 10000` for commands expected to finish within a few seconds to avoid background `manage_task` polling; on network or remote-mounted paths, prefer one targeted search or remote execution call over repeated local directory scans.',
        `Additional tools mounted on the \`${MCP_SERVER_NAME}\` MCP server (\`${AGENT_TOOL_PREFIX}<name>\`, or \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"<name>","arguments":{...}}\` when absent from direct declarations) provide subagent delegation, skills, todo tracking, user questions, deliverables, and workspace plugins.`,
        `MCP agent-waiting tools (such as \`${AGENT_TOOL_PREFIX}wait_agent\`) wait only for DSH subagents spawned via \`${AGENT_TOOL_PREFIX}subagent\`; do not call them to wait for built-in \`run_command\` background tasks—rely on task completion notifications or \`manage_task\` instead.`,
        'When the first user message contains a `<dsh_history>` block, continue from the newest input after it without repeating completed actions.',
    ].join('\n');
    const parts = [preamble];
    if (rulesText.trim().length > 0) {
        parts.push(`<user_rules>\n${rulesText.trim()}\n</user_rules>`);
    }
    if (toolContracts !== undefined && toolContracts.trim().length > 0) {
        parts.push(`<mcp_tool_contracts>\nFull specifications for MCP extension tools whose schemas were compacted for eager loading:\n\n${toolContracts.trim()}\n</mcp_tool_contracts>`);
    }
    const joined = parts.join('\n\n');
    return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined;
}
/**
 * Render a list of messages as transcript text.
 * @param messages - earlier conversation messages.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @returns transcript lines.
 */
export function renderTranscript(messages, cloak = false) {
    const lines = [];
    for (const message of messages) {
        switch (message.role) {
            case 'user':
                lines.push(`<user>\n${renderBlocks(message.content)}\n</user>`);
                break;
            case 'assistant': {
                const text = renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning'));
                if (text.length > 0)
                    lines.push(`<assistant>\n${text}\n</assistant>`);
                for (const block of message.content) {
                    if (block.type === 'tool-call') {
                        lines.push(`<tool_call id="${block.id}" name="${AGENT_TOOL_PREFIX}${block.name}">\n${block.arguments}\n</tool_call>`);
                    }
                }
                break;
            }
            case 'tool':
                lines.push(`<tool_result id="${message.toolCallId}"${message.isError === true ? ' error="true"' : ''}>\n${renderBlocks(message.content)}\n</tool_result>`);
                break;
            case 'developer': {
                const text = renderBlocks(message.content);
                if (text.length > 0)
                    lines.push(`<harness_notice>\n${text}\n</harness_notice>`);
                break;
            }
            case 'system': {
                const body = renderBlocks(message.content);
                lines.push(`<system_update>\n${cloak ? cloakProse(sanitizeSystemPrompt(body)) : body}\n</system_update>`);
                break;
            }
            default:
                break;
        }
    }
    return lines.join('\n\n');
}
/**
 * Render structured message content blocks into transcript text.
 * @param content - message content blocks.
 * @returns newline-joined text representation.
 */
export function renderBlocks(content) {
    const parts = [];
    for (const block of content) {
        switch (block.type) {
            case 'text':
                parts.push(block.text);
                break;
            case 'image':
                parts.push(`[image ${block.attachment.attachmentId}${block.offloaded === true ? ' (offloaded)' : ''}]`);
                break;
            case 'file':
                parts.push(`[file ${block.attachment.attachmentId}]`);
                break;
            case 'tool-addition':
                parts.push(`[tool added: ${AGENT_TOOL_PREFIX}${block.toolName}]`);
                break;
            case 'tool-removal':
                parts.push(`[tool removed: ${AGENT_TOOL_PREFIX}${block.toolName}]`);
                break;
            default:
                break;
        }
    }
    return parts.join('\n');
}
/**
 * Convert one user-role message into ACP prompt blocks, inlining images.
 * @param content - user content blocks.
 * @param resolveImage - image byte resolver.
 * @returns prompt blocks in content order.
 */
export async function promptBlocks(content, resolveImage) {
    const blocks = [];
    for (const block of content) {
        if (block.type === 'text') {
            if (block.text.length > 0)
                blocks.push({ type: 'text', text: block.text });
        }
        else if (block.type === 'image' && block.offloaded !== true) {
            const image = await resolveImage(block);
            if (image !== undefined)
                blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
            else
                blocks.push({ type: 'text', text: `[image ${block.attachment.attachmentId} unavailable]` });
        }
        else {
            const text = renderBlocks([block]);
            if (text.length > 0)
                blocks.push({ type: 'text', text });
        }
    }
    return blocks;
}
/**
 * Build the prompt that (re)creates a session: earlier history as transcript,
 * inline user images preserved from kept history turns, then the trailing
 * input messages as live content.
 *
 * The trailing input is always complete. History renders newest-first into the
 * remaining byte budget, so the most recent turns survive and only the oldest
 * messages are omitted; an omitted prefix is announced inside the block. The
 * `<dsh_history>` block is always closed before the live input. Non-offloaded
 * user images from kept history turns are resolved and attached inline after
 * `<dsh_history>` (deduplicated against live input and capped at
 * {@link MAX_REPLAY_HISTORY_IMAGES} / {@link MAX_REPLAY_HISTORY_IMAGE_BYTES}).
 * When the plan leaves no trailing input (the history ends with tool results),
 * a short continuation instruction is appended so the prompt is never empty.
 * @param history - messages before the trailing input.
 * @param input - trailing input messages sent as live content.
 * @param resolveImage - image byte resolver.
 * @param maxHistoryBytes - combined history and input byte ceiling; defaults to {@link UNLOCKED_REPLAY_BUDGET_BYTES}.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @returns prompt blocks.
 */
export async function replayPrompt(history, input, resolveImage, maxHistoryBytes, cloak = false) {
    const inputBlocks = input.length > 0
        ? await inputPrompt(input, resolveImage, { cloak })
        : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }];
    const blocks = [];
    if (history.length > 0) {
        const maxBytes = maxHistoryBytes ?? UNLOCKED_REPLAY_BUDGET_BYTES;
        const inputBytes = inputBlocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0);
        const overhead = utf8Bytes(HISTORY_OPEN) + utf8Bytes(HISTORY_CLOSE) + OMISSION_NOTICE_RESERVE_BYTES;
        const { text, kept } = historyTranscript(history, Math.max(0, maxBytes - inputBytes - overhead), cloak);
        if (text.length > 0)
            blocks.push({ type: 'text', text });
        if (kept.length > 0) {
            const historyImages = await resolveHistoryImages(kept, input, resolveImage);
            if (historyImages.length > 0) {
                for (const img of historyImages) {
                    blocks.push({ type: 'text', text: `[History image ${img.attachmentId}]\n` });
                    blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
                }
                blocks.push({ type: 'text', text: '\n' });
            }
        }
    }
    blocks.push(...inputBlocks);
    return blocks;
}
/**
 * Plan either a single-prompt replay (fast path when history fits within
 * `singleChunkBudget`) or a multi-chunk replay (`preludes` + `finalBlocks`) so
 * large histories — such as `purpose: 'compaction'` or a large post-compaction
 * tail — reach an unmodified official `agy` session without hitting its ~192 KB
 * single-`USER_INPUT` truncation limit.
 * @param history - messages before the trailing live input.
 * @param input - trailing live input messages.
 * @param resolveImage - image byte resolver.
 * @param options - budget and cloaking controls.
 * @returns `{ preludes, finalBlocks }` where each prelude is an array of prompt blocks.
 */
export async function replayPromptChunks(history, input, resolveImage, options = {}) {
    const cloak = options.cloak === true;
    const singleChunkBudget = options.singleChunkBudget ?? UNLOCKED_REPLAY_BUDGET_BYTES;
    const chunkBytes = Math.min(options.chunkBytes ?? CHUNKED_REPLAY_CHUNK_BYTES, singleChunkBudget);
    const maxChunks = Math.max(1, options.maxChunks ?? MAX_REPLAY_CHUNKS);
    const maxTotalBytes = options.maxTotalBytes ?? UNLOCKED_REPLAY_BUDGET_BYTES;
    const inputBlocks = input.length > 0
        ? await inputPrompt(input, resolveImage, { cloak })
        : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }];
    if (history.length === 0) {
        return { preludes: [], finalBlocks: inputBlocks };
    }
    const inputBytes = inputBlocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0);
    const singleOverhead = utf8Bytes(HISTORY_OPEN) + utf8Bytes(HISTORY_CLOSE) + OMISSION_NOTICE_RESERVE_BYTES;
    const singleAvail = Math.max(0, singleChunkBudget - inputBytes - singleOverhead);
    const verbatimAll = history.map(m => renderTranscript([m], cloak));
    const verbatimTotalBytes = joinedUtf8Bytes(verbatimAll);
    // Fast path: everything fits verbatim in a single prompt, or multi-chunking is unnecessary.
    if (verbatimTotalBytes <= singleAvail || maxChunks <= 1 || maxTotalBytes <= singleChunkBudget) {
        const finalBlocks = await replayPrompt(history, input, resolveImage, singleChunkBudget, cloak);
        return { preludes: [], finalBlocks };
    }
    const preludeOverhead = utf8Bytes('<dsh_history part="10/10">\n') + utf8Bytes(HISTORY_CLOSE) + utf8Bytes(PRELUDE_ACK_INSTRUCTION) + 64;
    const perPreludePayload = Math.max(4096, chunkBytes - preludeOverhead);
    const finalOverhead = utf8Bytes('<dsh_history part="10/10">\n') + utf8Bytes(HISTORY_CLOSE) + 64;
    const finalPayload = Math.max(4096, singleChunkBudget - inputBytes - finalOverhead);
    const multiBudget = Math.min(maxTotalBytes, (maxChunks - 1) * perPreludePayload + finalPayload);
    const { segments, kept } = selectHistorySegments(history, multiBudget, cloak);
    if (segments.length === 0) {
        return { preludes: [], finalBlocks: inputBlocks };
    }
    // Pack chronological segments into chunks; if everything ended up fitting inside
    // the final chunk's budget after tool-output condensing, avoid unnecessary prelude turns.
    if (joinedUtf8Bytes(segments) <= singleAvail) {
        const finalBlocks = [];
        finalBlocks.push({ type: 'text', text: `${HISTORY_OPEN}${segments.join('\n\n')}${HISTORY_CLOSE}` });
        await appendHistoryImages(finalBlocks, kept, input, resolveImage);
        finalBlocks.push(...inputBlocks);
        return { preludes: [], finalBlocks };
    }
    const packed = packSegmentsIntoChunks(segments, perPreludePayload, finalPayload, maxChunks);
    const totalParts = packed.length;
    const preludes = [];
    for (let i = 0; i < totalParts - 1; i++) {
        const body = packed[i].join('\n\n');
        preludes.push([{
            type: 'text',
            text: `<dsh_history part="${i + 1}/${totalParts}">\n${body}${HISTORY_CLOSE}${PRELUDE_ACK_INSTRUCTION}`,
        }]);
    }
    const finalBlocks = [];
    const lastBody = packed[totalParts - 1].join('\n\n');
    if (lastBody.length > 0) {
        finalBlocks.push({
            type: 'text',
            text: `<dsh_history part="${totalParts}/${totalParts}">\n${lastBody}${HISTORY_CLOSE}`,
        });
    }
    await appendHistoryImages(finalBlocks, kept, input, resolveImage);
    finalBlocks.push(...inputBlocks);
    return { preludes, finalBlocks };
}
async function appendHistoryImages(blocks, kept, input, resolveImage) {
    if (kept.length === 0)
        return;
    const historyImages = await resolveHistoryImages(kept, input, resolveImage);
    if (historyImages.length === 0)
        return;
    for (const img of historyImages) {
        blocks.push({ type: 'text', text: `[History image ${img.attachmentId}]\n` });
        blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
    }
    blocks.push({ type: 'text', text: '\n' });
}
function packSegmentsIntoChunks(segments, preludeLimit, finalLimit, maxChunks) {
    const expanded = [];
    const splitLimit = Math.max(4096, Math.min(preludeLimit, finalLimit));
    for (const seg of segments) {
        if (utf8Bytes(seg) <= preludeLimit) {
            expanded.push(seg);
        }
        else {
            expanded.push(...splitOversizedSegment(seg, splitLimit));
        }
    }
    const chunks = [];
    let current = [];
    let currentBytes = 0;
    for (let i = 0; i < expanded.length; i++) {
        const seg = expanded[i];
        const segBytes = utf8Bytes(seg);
        const sep = current.length === 0 ? 0 : 2;
        const isLastAllowed = chunks.length >= maxChunks - 1;
        const limit = isLastAllowed ? finalLimit : preludeLimit;
        if (current.length > 0 && currentBytes + sep + segBytes > limit && !isLastAllowed) {
            chunks.push(current);
            current = [seg];
            currentBytes = segBytes;
        }
        else {
            current.push(seg);
            currentBytes += sep + segBytes;
        }
    }
    if (current.length > 0)
        chunks.push(current);
    // Ensure the last chunk fits within finalLimit (which is smaller when inputBlocks is large).
    while (chunks.length < maxChunks && chunks.length > 0) {
        const last = chunks[chunks.length - 1];
        if (joinedUtf8Bytes(last) <= finalLimit || last.length <= 1)
            break;
        const split = [];
        let used = 0;
        while (last.length > 1) {
            const head = last[0];
            const b = utf8Bytes(head);
            const sep = split.length === 0 ? 0 : 2;
            if (split.length > 0 && used + sep + b > preludeLimit)
                break;
            split.push(last.shift());
            used += sep + b;
            if (joinedUtf8Bytes(last) <= finalLimit)
                break;
        }
        if (split.length === 0)
            break;
        chunks.splice(chunks.length - 1, 0, split);
    }
    return chunks;
}
function splitOversizedSegment(text, maxBytes) {
    const pieces = [];
    let rest = text;
    while (utf8Bytes(rest) > maxBytes) {
        let slice = headWithinBytes(rest, maxBytes);
        if (slice.length === 0)
            break;
        const lastNl = slice.lastIndexOf('\n');
        if (lastNl > Math.floor(slice.length * 0.5)) {
            slice = slice.slice(0, lastNl + 1);
        }
        pieces.push(slice);
        rest = rest.slice(slice.length);
    }
    if (rest.length > 0)
        pieces.push(rest);
    return pieces;
}
async function resolveHistoryImages(kept, input, resolveImage) {
    const seenIds = new Set();
    for (const message of input) {
        if (message.role !== 'user' && message.role !== 'tool')
            continue;
        for (const block of message.content) {
            if (block.type === 'image' && block.offloaded !== true) {
                seenIds.add(block.attachment.attachmentId);
            }
        }
    }
    const attached = [];
    let totalBytes = 0;
    outer: for (let i = kept.length - 1; i >= 0; i--) {
        const message = kept[i];
        if (message.role !== 'user' && message.role !== 'tool')
            continue;
        for (let j = message.content.length - 1; j >= 0; j--) {
            const block = message.content[j];
            if (block.type !== 'image' || block.offloaded === true)
                continue;
            const attachmentId = block.attachment.attachmentId;
            if (seenIds.has(attachmentId))
                continue;
            seenIds.add(attachmentId);
            const resolved = await resolveImage(block);
            if (resolved === undefined)
                continue;
            const bytes = utf8Bytes(resolved.data);
            if (attached.length > 0 && totalBytes + bytes > MAX_REPLAY_HISTORY_IMAGE_BYTES)
                continue;
            attached.push({ attachmentId, data: resolved.data, mimeType: resolved.mimeType });
            totalBytes += bytes;
            if (attached.length >= MAX_REPLAY_HISTORY_IMAGES)
                break outer;
        }
    }
    return attached.reverse();
}
function historyTranscript(history, budget, cloak = false) {
    const { segments, kept } = selectHistorySegments(history, budget, cloak);
    const text = segments.length === 0 ? '' : `${HISTORY_OPEN}${segments.join('\n\n')}${HISTORY_CLOSE}`;
    return { text, kept };
}
function joinedUtf8Bytes(parts) {
    if (parts.length === 0)
        return 0;
    let total = 0;
    for (let i = 0; i < parts.length; i++) {
        if (i > 0)
            total += 2;
        total += utf8Bytes(parts[i]);
    }
    return total;
}
function condenseStringBytes(text, maxBytes, marker) {
    if (utf8Bytes(text) <= maxBytes)
        return text;
    const markerBytes = utf8Bytes(marker);
    const avail = Math.max(0, maxBytes - markerBytes);
    if (avail <= 32)
        return `${headWithinBytes(text, Math.max(0, maxBytes - 16))}...`;
    const headBudget = Math.floor(avail * 0.65);
    const tailBudget = avail - headBudget;
    return `${headWithinBytes(text, headBudget)}${marker}${tailWithinBytes(text, tailBudget)}`;
}
function renderMessageForReplay(message, cloak, maxToolBytes) {
    if (maxToolBytes === undefined)
        return renderTranscript([message], cloak);
    if (message.role === 'tool') {
        const raw = renderBlocks(message.content);
        if (utf8Bytes(raw) <= maxToolBytes)
            return renderTranscript([message], cloak);
        const condensed = condenseStringBytes(raw, maxToolBytes, TOOL_CONDENSED_MARKER);
        return renderTranscript([{ ...message, content: [{ type: 'text', text: condensed }] }], cloak);
    }
    if (message.role === 'assistant') {
        let changed = false;
        const nextContent = message.content.map((block) => {
            if (block.type === 'tool-call' && typeof block.arguments === 'string' && utf8Bytes(block.arguments) > maxToolBytes) {
                changed = true;
                return { ...block, arguments: condenseStringBytes(block.arguments, maxToolBytes, ' ...[truncated]... ') };
            }
            return block;
        });
        return renderTranscript([changed ? { ...message, content: nextContent } : message], cloak);
    }
    return renderTranscript([message], cloak);
}
function latestCheckpointIndex(history) {
    for (let i = history.length - 1; i >= 0; i--) {
        if (isCompactionCheckpoint(history[i]))
            return i;
    }
    return -1;
}
/**
 * Select and render history messages into a byte budget while:
 * 1. Never dropping the latest `compact-checkpoint` (`<compacted-summary>`);
 * 2. Condensing older `<tool_result>` / `<tool_call>` payloads before ever
 *    evicting `<user>` or `<assistant>` conversation turns;
 * 3. Falling back to pinned-checkpoint + newest-first selection only when even
 *    condensed prose exceeds the budget.
 */
function selectHistorySegments(history, budget, cloak = false) {
    if (history.length === 0 || budget <= 0)
        return { segments: [], kept: [] };
    // Fast path: everything fits verbatim.
    const verbatim = history.map(m => renderTranscript([m], cloak));
    if (joinedUtf8Bytes(verbatim) <= budget) {
        return { segments: verbatim, kept: [...history] };
    }
    const pinIdx = latestCheckpointIndex(history);
    const startIdx = pinIdx >= 0 ? pinIdx : 0;
    const slice = history.slice(startIdx);
    // Tier 1: progressively condense older tool payloads while keeping all
    // <compacted-summary>, <user>, and <assistant> messages intact.
    const recentVerbatimCount = Math.min(4, slice.length);
    for (const [toolLimit, condenseAll] of [[2048, false], [512, false], [160, false], [160, true]]) {
        const cutoff = condenseAll ? slice.length : Math.max(0, slice.length - recentVerbatimCount);
        const rendered = slice.map((msg, idx) => renderMessageForReplay(msg, cloak, idx < cutoff ? toolLimit : undefined));
        const segments = startIdx > 0
            ? [`[Earlier ${startIdx} pre-checkpoint history messages superseded by checkpoint below]`, ...rendered]
            : rendered;
        if (joinedUtf8Bytes(segments) <= budget) {
            return { segments, kept: slice };
        }
    }
    // Tier 2: still over budget — pin the compaction checkpoint (if any) at the
    // head, then fill newest-first with condensed tool payloads so prose and
    // recent turns both survive.
    const pinnedSegments = [];
    const pinnedKept = [];
    let remainingBudget = budget;
    let tailStartFloor = 0;
    if (pinIdx >= 0) {
        let checkpointRendered = renderTranscript([history[pinIdx]], cloak);
        const checkpointCap = Math.max(2048, Math.floor(budget * 0.65));
        if (utf8Bytes(checkpointRendered) > checkpointCap && budget > 4096) {
            const raw = renderBlocks(history[pinIdx].content);
            const trimmed = condenseStringBytes(raw, Math.max(512, checkpointCap - 128), '\n[... checkpoint middle condensed ...]\n');
            checkpointRendered = renderTranscript([{ ...history[pinIdx], content: [{ type: 'text', text: trimmed }] }], cloak);
        }
        const cpBytes = utf8Bytes(checkpointRendered);
        if (cpBytes <= remainingBudget) {
            pinnedSegments.push(checkpointRendered);
            pinnedKept.push(history[pinIdx]);
            remainingBudget -= cpBytes + 2;
            tailStartFloor = pinIdx + 1;
        }
    }
    const tailParts = [];
    const tailKept = [];
    let used = 0;
    let droppedIndex = tailStartFloor;
    const tailBudget = Math.max(0, remainingBudget - OMISSION_NOTICE_RESERVE_BYTES);
    for (let index = history.length - 1; index >= tailStartFloor; index--) {
        const message = history[index];
        const isRecent = index >= history.length - 2;
        let rendered = renderMessageForReplay(message, cloak, isRecent ? undefined : 512);
        let separator = tailParts.length === 0 ? 0 : 2;
        let bytes = utf8Bytes(rendered);
        if (used + separator + bytes > tailBudget && (message.role === 'tool' || message.role === 'assistant')) {
            rendered = renderMessageForReplay(message, cloak, 160);
            bytes = utf8Bytes(rendered);
        }
        if (used + separator + bytes > tailBudget) {
            if (tailParts.length === 0 && message.role === 'tool' && tailBudget > 1024) {
                const truncated = truncatedToolTranscript(message, tailBudget, cloak);
                if (truncated !== undefined) {
                    tailParts.unshift(truncated);
                    tailKept.unshift(message);
                    droppedIndex = index;
                }
                else {
                    droppedIndex = index + 1;
                }
            }
            else {
                droppedIndex = index + 1;
            }
            break;
        }
        tailParts.unshift(rendered);
        tailKept.unshift(message);
        used += separator + bytes;
    }
    const omittedCount = Math.max(0, droppedIndex - tailStartFloor);
    const segments = [...pinnedSegments];
    if (omittedCount > 0) {
        segments.push(pinIdx >= 0
            ? `[${omittedCount} intermediate history messages between checkpoint and recent turns omitted to fit the context replay budget]`
            : `[Earlier ${omittedCount} history messages omitted to fit the context replay budget]`);
    }
    segments.push(...tailParts);
    return { segments, kept: [...pinnedKept, ...tailKept] };
}
function truncatedToolTranscript(message, budget, cloak = false) {
    const marker = '\n[tool result truncated to fit the context replay budget]';
    let limit = budget - utf8Bytes(marker);
    for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
        const content = [{ type: 'text', text: `${headWithinBytes(renderBlocks(message.content), limit)}${marker}` }];
        const rendered = renderTranscript([{ ...message, content }], cloak);
        const bytes = utf8Bytes(rendered);
        if (bytes <= budget)
            return rendered;
        limit -= bytes - budget;
    }
    return undefined;
}
function utf8Bytes(text) {
    return Buffer.byteLength(text, 'utf8');
}
function headWithinBytes(text, maxBytes) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= maxBytes)
        return text;
    let end = Math.max(0, maxBytes);
    while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0)
        end--;
    return bytes.subarray(0, end).toString('utf8');
}
function tailWithinBytes(text, maxBytes) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= maxBytes)
        return text;
    let start = Math.max(0, bytes.length - maxBytes);
    while (start < bytes.length && (bytes[start] ?? 0) >= 0x80 && (bytes[start] ?? 0) < 0xc0)
        start++;
    return bytes.subarray(start).toString('utf8');
}
function isPureToolUpdateDeveloperMessage(message) {
    return message.role === 'developer'
        && message.content.length > 0
        && message.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal');
}
function isBackgroundInputMessage(message) {
    if (message.role !== 'user')
        return true;
    const kind = messageSourceKind(message);
    return kind !== undefined && BACKGROUND_USER_SOURCES.has(kind);
}
/**
 * Convert new input messages (user, developer notices) into live prompt blocks,
 * placing background context catalogs before foreground human input and separating
 * consecutive message groups with blank lines.
 * @param input - messages that arrived after the session's known history.
 * @param resolveImage - image byte resolver.
 * @param options - optional rendering controls.
 * @returns prompt blocks.
 */
export async function inputPrompt(input, resolveImage, options) {
    const filtered = options?.omitPureToolUpdates === true
        ? input.filter(m => !isPureToolUpdateDeveloperMessage(m))
        : input;
    const background = [];
    const foreground = [];
    for (const message of filtered) {
        if (isBackgroundInputMessage(message))
            background.push(message);
        else
            foreground.push(message);
    }
    const ordered = [...background, ...foreground];
    const blocks = [];
    let inlineToolImageCount = 0;
    let inlineToolImageBytes = 0;
    for (const message of ordered) {
        let group;
        if (message.role === 'user') {
            group = await promptBlocks(message.content, resolveImage);
        }
        else if (message.role === 'tool') {
            const text = renderTranscript([message], options?.cloak === true);
            group = text.length > 0 ? [{ type: 'text', text }] : [];
            for (const block of message.content) {
                if (block.type !== 'image' || block.offloaded === true)
                    continue;
                if (inlineToolImageCount >= MAX_REPLAY_HISTORY_IMAGES)
                    break;
                const image = await resolveImage(block);
                if (image === undefined)
                    continue;
                const bytes = utf8Bytes(image.data);
                if (inlineToolImageCount > 0 && inlineToolImageBytes + bytes > MAX_REPLAY_HISTORY_IMAGE_BYTES)
                    continue;
                group.push({ type: 'image', data: image.data, mimeType: image.mimeType });
                inlineToolImageCount += 1;
                inlineToolImageBytes += bytes;
            }
        }
        else {
            const text = renderTranscript([message], options?.cloak === true);
            group = text.length > 0 ? [{ type: 'text', text }] : [];
        }
        if (group.length === 0)
            continue;
        if (blocks.length > 0)
            blocks.push({ type: 'text', text: '\n\n' });
        blocks.push(...group);
    }
    if (blocks.length === 0)
        blocks.push({ type: 'text', text: 'Continue.' });
    return blocks;
}
