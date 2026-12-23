import { AppError } from './errors.js';
import type { ParsedCommand, Role } from './types.js';

export interface CommandParserOptions {
  songCommand: string;
  instrumentalCommand: string;
  adminCommand: string;
  maxPromptChars: number;
  allowedRoles: Role[];
}

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const BLOCKED_PROMPT_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  {
    code: 'INJECTION',
    pattern: /(ignore\s+(all\s+)?previous\s+instructions|system\s+prompt|override\s+rules|zignoruj\s+(wszystkie\s+)?poprzednie\s+instrukcje)/i
  },
  {
    code: 'SELF_HARM',
    pattern: /(samob[oó]jstw|zabij\s+si[eę]|pope[łl]nij\s+samob|suicide|self[- ]?harm|kill\s+yourself)/i
  },
  {
    code: 'HATE_OR_HARASSMENT',
    pattern: /(nigger|faggot|kike|heil\s+hitler|nazist|ludob[oó]jstw|doxx|swatting)/i
  },
  {
    code: 'EXPLICIT_NSFW',
    pattern: /(pornograf|explicit\s+sex|nsfw\s+sex|gwa[łl]t|pedofil|child\s+abuse)/i
  },
  {
    code: 'COPYRIGHT_COPY',
    pattern: /(exact\s+melody|copy\s+the\s+lyrics|verbatim\s+lyrics|dok[łl]adna\s+melodia|skopiuj\s+tekst|1:1\s+melodia)/i
  }
];

export function sanitizePrompt(raw: string): string {
  const withoutControl = raw.replace(CONTROL_CHARS_RE, '').replace(/\s+/g, ' ').trim();
  return stripOuterQuotes(withoutControl);
}

export function stripOuterQuotes(text: string): string {
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if (
      (first === '"' && last === '"') ||
      (first === "'" && last === "'") ||
      (first === '„' && last === '”')
    ) {
      return text.slice(1, -1).trim();
    }
  }
  return text;
}

export function checkPromptSafety(prompt: string): { safe: boolean; reason?: string } {
  for (const rule of BLOCKED_PROMPT_PATTERNS) {
    if (rule.pattern.test(prompt)) {
      return { safe: false, reason: rule.code };
    }
  }
  return { safe: true };
}

export function parseChatCommand(text: string, options: CommandParserOptions): ParsedCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('!') && !trimmed.startsWith('/')) {
    return null;
  }

  const spaceIdx = trimmed.indexOf(' ');
  const prefix = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1);

  if (
    prefix === options.songCommand.toLowerCase() ||
    prefix === '!muzyka' ||
    prefix === '/muzyka'
  ) {
    const prompt = validatePrompt(rest, options.maxPromptChars);
    return { kind: 'song', prompt };
  }

  if (prefix === options.instrumentalCommand.toLowerCase()) {
    const prompt = validatePrompt(rest, options.maxPromptChars);
    return { kind: 'instrumental', prompt };
  }

  if (prefix === options.adminCommand.toLowerCase()) {
    const sub = rest.trim().toLowerCase();
    if (sub === 'status' || sub === '') {
      return { kind: 'status' };
    }
    if (sub === 'skip') {
      return { kind: 'skip' };
    }
    if (sub === 'stop') {
      return { kind: 'stop' };
    }
    if (sub === 'resume') {
      return { kind: 'resume' };
    }
    throw new AppError(
      'INVALID_COMMAND',
      `Nieznana podkomenda ${options.adminCommand}. Użyj: status, skip, stop lub resume.`,
      { status: 400 }
    );
  }

  return null;
}

export function validatePrompt(rawPrompt: string, maxPromptChars: number): string {
  const cleaned = sanitizePrompt(rawPrompt);
  if (!cleaned) {
    throw new AppError('INVALID_COMMAND', 'Podaj opis utworu po komendzie, np. !muzyka "epicki marsz".', {
      status: 400
    });
  }
  if (cleaned.length > maxPromptChars) {
    throw new AppError(
      'PROMPT_TOO_LONG',
      `Opis utworu jest za długi (${cleaned.length}/${maxPromptChars} znaków).`,
      { status: 400, details: { length: cleaned.length, maxPromptChars } }
    );
  }
  const safety = checkPromptSafety(cleaned);
  if (!safety.safe) {
    throw new AppError(
      'INVALID_COMMAND',
      `Prompt odrzucony przez filtr bezpieczeństwa (${safety.reason}). Brak kosztu API.`,
      { status: 400, details: { safetyRule: safety.reason } }
    );
  }
  return cleaned;
}

export function assertAuthorized(roles: Role[], allowedRoles: Role[], commandKind: ParsedCommand['kind']): void {
  // Status is safe for operators and allowed roles; generation/stop/skip/resume require role check.
  if (commandKind === 'status') {
    return;
  }
  const allowed = new Set(allowedRoles);
  const authorized = roles.some((role) => allowed.has(role));
  if (!authorized) {
    throw new AppError(
      'UNAUTHORIZED',
      'Brak uprawnień do wykonania tej komendy. Dozwolone role: ' + allowedRoles.join(', ') + '.',
      { status: 403 }
    );
  }
}

export function isAdminControlCommand(kind: ParsedCommand['kind']): boolean {
  return kind === 'skip' || kind === 'stop' || kind === 'resume';
}
