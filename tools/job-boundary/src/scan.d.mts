export type Category =
  | "network" | "database" | "environment" | "local_files" | "native"
  | "dynamic_loading" | "process" | "unknown_import" | "type_only"
  | "missing_file" | "cycle" | "outside_root" | "uncertain";

export interface Limits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFindings: number;
  maxImports: number;
}

export interface Location {
  /** One-based line and UTF-16 column. */
  line: number;
  column: number;
}

export interface Finding extends Location {
  file: string;
  category: Category;
  code: string;
  message: string;
  module?: string;
  members?: string[];
}

export type Specifier =
  | { kind: "builtin" | "package"; name: string; categories: Category[] }
  | { kind: "relative" | "absolute" | "url" | "subpath_import" | "other" };

export interface ImportSite extends Location {
  from: string;
}

export interface Dependency extends ImportSite {
  via: "import" | "export" | "import_equals" | "dynamic" | "require" | "get_builtin";
  typeOnly: boolean;
  kind: Specifier["kind"];
  /** The literal alias prefix. A resolved local source uses kind "relative". */
  alias?: "@/";
  /** Root-relative source path, module name or null for an omitted target. */
  target: string | null;
}

export interface SourceFile {
  path: string;
  importedBy: ImportSite | null;
  bytes?: number;
  status: "parsed" | "parse_error" | "partial" | "unreadable" | "too_large" | "byte_limit";
}

export interface Report {
  schemaVersion: 1;
  tool: "job-boundary";
  entry: string;
  reviewRequired: boolean;
  files: SourceFile[];
  imports: Dependency[];
  findings: Finding[];
  /** Strongly connected components, each sorted by file name. */
  cycles: string[][];
  counts: Record<Category, number>;
  advice: Partial<Record<Category, string>>;
  truncated: boolean;
  limits: Limits;
  notice: string;
}

export class ScanRefused extends Error {
  constructor(code: string, message: string);
  code: string;
}

export const SCHEMA_VERSION: 1;
export const DEFAULT_LIMITS: Readonly<Limits>;
export const NOTICE: string;
export const CATEGORIES: readonly Category[];
export function classifySpecifier(spec: string): Specifier;
export function scan(entry: string, options?: { root?: string; atRoot?: string; limits?: Partial<Limits> }): Report;
