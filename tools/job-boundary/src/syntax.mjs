import ts from "typescript";

// Bind a single in-memory file on demand. Even /// reference directives,
// package names and ambient type roots cannot cause a filesystem lookup.
function localBindings(file) {
  const host = {
    getSourceFile: (name) => name === file.fileName ? file : undefined,
    getDefaultLibFileName: () => "",
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: () => false,
    readFile: () => undefined,
    writeFile: () => {},
  };
  const options = { noEmit: true, noLib: true, noResolve: true, types: [], allowJs: true };
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
  return (node) => {
    const symbol = checker.resolveName(node.text, node, ts.SymbolFlags.Value, false);
    return symbol?.declarations?.some((decl) =>
      !(decl.flags & ts.NodeFlags.Ambient) && !ts.isTypeOnlyImportOrExportDeclaration(decl));
  };
}

const isWrapper = (node) => ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
  ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node);
function unwrap(node) {
  while (isWrapper(node)) node = node.expression;
  return node;
}

const member = (node) => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);
function key(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}
// A client supplied by the caller may leave no driver import. Look for
// strong SQL cues without retaining statement text or evaluating the argument.
const sqlMethods = new Set(["query", "execute", "prepare", "$queryRawUnsafe", "$executeRawUnsafe"]);
function resemblesStatement(arg) {
  if (!arg) return false;
  let expr = unwrap(arg);
  if (ts.isObjectLiteralExpression(expr)) {
    const text = expr.properties.find((p) => ts.isPropertyAssignment(p) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === "text");
    if (!text) return false;
    expr = unwrap(text.initializer);
  }
  while (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    expr = unwrap(expr.left);
  }
  const prefix = ts.isStringLiteralLike(expr) ? expr.text : ts.isTemplateExpression(expr) ? expr.head.text : "";
  return statementLike(prefix);
}
const statementLimit = 384;
function statementLike(prefix) {
  const head = prefix.slice(0, statementLimit).trimStart();
  return /^(?:insert\s+into|delete\s+from|merge\s+into|(?:create|alter|drop)\s+table)\b/i.test(head) ||
    /^select\s+(?:[0-9*$]|[\s\S]*\bfrom\b)/i.test(head) ||
    /^update\s+\S+\s+set\b/i.test(head) ||
    /^(?:begin|commit|rollback)\s*;?\s*$/i.test(head);
}

// A tag can build a query without executing it. Match only the literal
// parts, using a placeholder for each expression. The normal traversal
// still checks expressions separately for other dependencies.
const sqlTags = new Set(["sql", "SQL", "$queryRaw", "$executeRaw"]);
function sqlTag(node) {
  const tag = unwrap(node.tag);
  if (!sqlTags.has(ts.isIdentifier(tag) ? tag.text : key(tag))) return false;
  const template = node.template;
  if (!ts.isTemplateExpression(template)) return statementLike(template.text ?? "");
  let text = template.head.text.slice(0, statementLimit);
  for (const span of template.templateSpans) {
    if (text.length >= statementLimit) break;
    text += " $ " + span.literal.text.slice(0, statementLimit - text.length);
  }
  return statementLike(text);
}

// Common Prisma clients and Wasp job contexts can be injected without
// importing a driver. Require a static model name as well as a known method.
const modelMethods = new Set([
  "findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count", "aggregate", "groupBy",
  "create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "delete", "deleteMany", "upsert",
]);
function modelMethod(callee) {
  const method = key(callee);
  if (!modelMethods.has(method)) return;
  const model = unwrap(callee.expression);
  const name = key(model);
  if (!name) return;
  const client = unwrap(model.expression);
  if ((ts.isIdentifier(client) ? client.text : key(client)) === "prisma") return method;
  if (key(client) !== "entities" || !/^[A-Z]/.test(name)) return;
  const base = unwrap(client.expression);
  if (ts.isIdentifier(base) && (base.text === "context" || base.text === "ctx")) return method;
}

const meta = (node) => ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword;
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
const MODULE = new Set(["module"]);
const FUNCTIONS = new Set(["fetch", "require", "eval", "Function", "Worker", "SharedWorker",
  "WebSocket", "EventSource", "XMLHttpRequest", "__dirname", "__filename", "process"]);

function isReference(node) {
  const p = node.parent;
  if (ts.isShorthandPropertyAssignment(p)) return true;
  if (p.name === node || p.propertyName === node || p.label === node) return false;
  return !ts.isExportSpecifier(p) && !ts.isImportSpecifier(p) && !ts.isJsxAttribute(p);
}

function describeEnv(node) {
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === node && /^[a-z_][a-z0-9_]{0,63}$/i.test(p.name.text)) {
    return `uses environment variable ${p.name.text}`;
  }
  return "uses the environment object";
}

function inlineTypes(bindings) {
  return bindings?.elements?.length > 0 && bindings.elements.every((item) => item.isTypeOnly);
}

export function analyze(name, text, report, dependency) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  let local;
  function globalIdentifier(node, names) {
    if (!ts.isIdentifier(node) || !names.has(node.text)) return false;
    local ??= localBindings(file);
    return !local(node);
  }

  const globalObject = (node) => globalIdentifier(unwrap(node), GLOBAL_OBJECTS);
  function globalName(node) {
    if (globalIdentifier(node, FUNCTIONS)) return node.text;
    if (member(node) && FUNCTIONS.has(key(node)) && globalObject(node.expression)) return key(node);
  }
  function at(position) {
    const { line, character } = file.getLineAndCharacterOfPosition(position);
    return { line: line + 1, column: character + 1 };
  }
  const pos = (node) => at(node.getStart(file));
  const emit = (node, ...args) => report(pos(node), ...args);

  const errors = file.parseDiagnostics;
  if (errors.length) {
    report(at(errors[0].start ?? 0), "uncertain", "parse_error",
      `${errors.length} syntax error(s) here or later. Fix parsing and rescan.`);
  }

  function processMember(node, property) {
    if (property === "env") emit(node, "environment", "env_access", describeEnv(node));
    else if (property === "cwd") emit(node, "local_files", "working_directory", "uses the current working directory");
    else if (["dlopen", "binding", "_linkedBinding"].includes(property)) emit(node, "native", "process_native", `uses process.${property}`);
    else if (["exit", "kill", "abort", "chdir", "setuid", "setgid"].includes(property)) emit(node, "process", "process_control", `uses process.${property}`);
    else if (property === "getBuiltinModule") emit(node, "dynamic_loading", "get_builtin_module", "loads a Node built-in at runtime");
    else emit(node, "process", "process_access", "depends on the Node process");
  }

  function reference(node, name, call) {
    if (name === "fetch") emit(node, "network", call ? "fetch_call" : "fetch_reference", "uses global fetch");
    else if (name === "Function") emit(node, "dynamic_loading", "function_constructor", "uses the Function constructor");
    else if (name === "eval") emit(node, "dynamic_loading", "eval", "uses eval");
    else if (name === "require") emit(node, "dynamic_loading", "require_reference", "uses require indirectly");
    else if (name === "process") emit(node, "process", "process_reference", "uses the Node process object");
    else if (name === "__dirname" || name === "__filename") emit(node, "local_files", "module_location", `uses ${name}`);
    else if (["WebSocket", "EventSource", "XMLHttpRequest"].includes(name)) emit(node, "network", "network_constructor", `uses ${name}`);
    else if (name === "Worker" || name === "SharedWorker") emit(node, "process", "worker_constructor", `uses ${name}`);
  }

  function checkReference(node, name) {
    let outer = node;
    while (isWrapper(outer.parent)) outer = outer.parent;
    const parent = outer.parent;
    if (name === "process" && member(parent) && parent.expression === outer) return;
    if (name === "process" && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) return;
    const call = ts.isCallExpression(parent) && parent.expression === outer;
    if (name === "require" && call) return; // Handled as an import below.
    reference(node, name, call);
  }

  function checkMember(node) {
    const base = unwrap(node.expression);
    const property = key(node);
    if (globalName(base) === "process") processMember(node, property);
    else if (meta(base)) {
      if (property === "env") emit(node, "environment", "env_access", describeEnv(node));
      else if (property === "resolve") emit(node, "dynamic_loading", "import_meta_resolve", "resolves a module path at runtime");
      else emit(node, "local_files", "module_location", "uses module metadata or location");
    } else if (property === "env" && ts.isIdentifier(base) && ["Bun", "Deno"].includes(base.text)) {
      local ??= localBindings(file);
      if (!local(base)) emit(node, "environment", "env_access", describeEnv(node));
    } else {
      const name = globalName(node);
      if (name) checkReference(node, name);
    }
  }

  function destructured(node) {
    const base = unwrap(node.initializer);
    const process = globalName(base) === "process";
    if (!process && !globalObject(base) && !meta(base)) return;
    for (const item of node.name.elements) {
      const property = item.propertyName ?? item.name;
      const name = ts.isIdentifier(property) || ts.isStringLiteralLike(property) ? property.text : undefined;
      if (process) processMember(item, name);
      else if (meta(base)) {
        if (name === "env") emit(item, "environment", "env_access", "uses the environment object");
        else emit(item, "local_files", "module_location", "uses module metadata or location");
      } else reference(item, name, false);
    }
  }

  function call(node) {
    const callee = unwrap(node.expression);
    if (sqlMethods.has(key(callee)) && resemblesStatement(node.arguments[0])) {
      emit(node, "database", "sql_call", "passes SQL-like text to a database method. Confirm the client and retry behavior.");
    }
    const method = modelMethod(callee);
    if (method) emit(node, "database", "orm_call",
      `calls a Prisma-style ${method}() method. Confirm the client and retry behavior.`);
    const lazy = callee.kind === ts.SyntaxKind.ImportKeyword;
    const builtin = member(callee) && key(callee) === "getBuiltinModule" && globalName(unwrap(callee.expression)) === "process";
    const commonjs = globalName(callee) === "require" ||
      (member(callee) && key(callee) === "require" && globalIdentifier(unwrap(callee.expression), MODULE));
    if (!lazy && !commonjs && !builtin) return;
    const arg = node.arguments[0] && unwrap(node.arguments[0]);
    if (!arg || !ts.isStringLiteralLike(arg)) {
      if (!builtin) emit(node, "dynamic_loading", lazy ? "dynamic_import_expression" : "require_call",
        "computed module path. Review the possible targets.");
      return;
    }
    if (lazy) emit(node, "dynamic_loading", "dynamic_import", "loads a module lazily with import()");
    const spec = builtin && !arg.text.startsWith("node:") ? "node:" + arg.text : arg.text;
    dependency(pos(node), spec, lazy ? "dynamic" : builtin ? "get_builtin" : "require", false);
  }

  function visit(node) {
    if (ts.isInterfaceDeclaration(node) || (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword)) return;
    if (node.flags & ts.NodeFlags.Ambient || (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      dependency(pos(node), node.moduleSpecifier.text, "import", !!clause?.isTypeOnly,
        !clause?.name && inlineTypes(clause?.namedBindings));
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        dependency(pos(node), node.moduleSpecifier.text, "export", node.isTypeOnly, inlineTypes(node.exportClause));
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = node.moduleReference.expression;
      if (ts.isStringLiteral(spec)) dependency(pos(node), spec.text, "import_equals", node.isTypeOnly);
      return;
    }
    if (ts.isCallExpression(node)) call(node);
    else if (ts.isTaggedTemplateExpression(node)) {
      if (sqlTag(node)) emit(node, "database", "sql_tag", "uses a SQL-like tagged template. Check where the query runs.");
    }
    else if (member(node)) checkMember(node);
    else if (meta(node) && !member(node.parent) && !(ts.isVariableDeclaration(node.parent) && ts.isObjectBindingPattern(node.parent.name))) {
      emit(node, "local_files", "module_location", "uses module metadata or location");
    }
    else if (ts.isIdentifier(node) && isReference(node) && globalIdentifier(node, FUNCTIONS)) checkReference(node, node.text);
    else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)) destructured(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return errors.length ? "parse_error" : "parsed";
}
