# Yggdrasil

Code intelligence engine that indexes codebases into a searchable knowledge graph. Extracts symbols, builds call graphs, and provides blast radius analysis via MCP tools for AI coding agents.

Named after the Norse world tree connecting all realms — companion to [Muninn](../muninn) (memory/conversations) and [Huginn](../huginn) (knowledge search).

## What it does

Given a multi-repo codebase, Yggdrasil:

1. Parses every source file into an AST (Java, Kotlin, TypeScript; `.js`/`.jsx` parse as TSX)
2. Extracts all symbols (classes, methods, interfaces, etc.) with their signatures
3. Resolves imports and builds a call graph between symbols
4. Generates embeddings for semantic search
5. Exposes everything as MCP tools that AI agents can call

```mermaid
graph LR
    A[Source Files] --> B[Tree-sitter AST]
    B --> C[Symbol Extraction]
    C --> D[Import Resolution]
    D --> E[Call Graph]
    C --> F[Embeddings]
    E --> G[(PostgreSQL)]
    F --> G
    G --> H[MCP Server]
    H --> I[AI Agent]
```

## Quick start

```bash
bun install
bun run db:migrate                    # Apply schema to Postgres
bun run index ~/source/nav/melosys-api   # Index a codebase
bun run search "BehandlingService"    # Search from CLI
bun run start                         # Start MCP server on port 9130
bun run dev                           # …or in watch mode (auto-reload on edits)
```

## Architecture

### Indexing pipeline

**TypeScript names.** A top-level TypeScript (or `.js`/`.jsx`) symbol's `package_name` is its module: the file path from the repo root, extension stripped, every other `.` replaced by `_` (`src/hooks/useCallbackState`, `src/x/foo_test`). Its qualified name is `<module>.<name>` (`src/hooks/useCallbackState.useAsyncCallbackState`), and a class member's is `<module>.<Class>.<member>`. Top-level `const`/`let`/`var` bound to an arrow function or function expression is stored as kind `function`, and a field bound to one in a class declaration as kind `method`. An arrow or function expression bound to a `const` inside a function is not a symbol, nor is an arrow field of a class expression, an anonymous `export default class` or an `abstract class`; an arrow field of a class declared inside a function is a method of that (local) class. An `abstract class` is not stored as a class: its ordinary methods are stored as methods with no parent (`<module>.<method>`). A declaration inside a function, arrow, function expression or method body (`function helper() {}` in a component) is stored as local (`is_local`), as in Java and Kotlin; its qualified name still has the module prefix. TypeScript calls are described under **TypeScript calls** below.

**TypeScript imports and exports.** Java resolves an import by its dotted name; TypeScript resolves it by file. Phase 1 stores each TypeScript file's import bindings (`ci_ts_imports`: named, default, namespace, aliased, type-only) and exports (`ci_ts_exports`: declarations, `export { X }`, `export default X`, `export … from`, `export * from`, `export * as X from`). Phase 2, before the call graph, rebuilds `ci_ts_bindings` for the whole repo: each import binding (`role = 'import'`, `name` = the local name) and each name a module exports (`role = 'export'`, `export *` expanded, `default` not passed on) maps to a symbol (`target_symbol_id`) or, for a namespace (`import * as X`, `export * as X`, `export { X }` of a namespace import), a module (`target_file_id`). A relative specifier resolves as `moduleResolution: bundler` does: the exact file, then `.ts`, `.tsx`, `.js`, `.jsx`, then `index.*` (a `.js` specifier also matches the `.ts` beside it; a directory specifier such as `./x/`, `.` or `..` matches only `index.*`); re-exports are followed at most 5 hops. An explicit export wins over `export *`. A name that one `export *` source exports resolves through that source only, even when that source's export of it does not resolve (a package, a missing file, a cycle); a name that two or more sources export is ambiguous and stays unresolved unless every one of them reaches the same symbol or module; one whose path fails, the hop limit included, beside one that reaches a target makes the name ambiguous, and when none reaches a target the first source's failure stands. An `export * from` a package or a missing file provides no names. A default export `hoc(X)` or `hoc(…)(X)` resolves to `X` when `X` is a symbol of the same file. Only resolved names have a row. Unresolved: package and alias specifiers, asset imports, and names whose declaration is not a stored symbol (non-function `const`s, HOC-wrapped consts such as `connect(…)(…)`, `forwardRef(…)`, `createSelector(…)`, an object literal default export). No `imports` edges are created for TypeScript. A member chain `Api.Trygdeavgift.hentX` resolves by looking up `Api` as an import of the file, then each further step as an export of the module the previous step named.

**TypeScript calls.** Phase 1 stores each call and each JSX use (`<Foo />`, `<Nav.Alert>`; not an intrinsic element such as `<div>`) as a call site whose callee is a member chain: `useX(…)` (no receiver), `this.m()`, `Api.Trygdeavgift.hentX(…)` (receiver `Api.Trygdeavgift`). A site belongs to the outermost stored function, method or constructor around it, as for Java and Kotlin (see below): a top-level function, a top-level `const`/`let`/`var` arrow or function expression, a class or object-literal method, or a class-field arrow. Module-level code has no owner, so calls in a module-level JSX constant (`const Melding = <Nav.Alert>…`), in the arguments of a top-level `forwardRef(…)`, `createSelector(…)` or `connect(…)`, and in vitest `describe`/`it` callbacks are not stored; most test-file calls are dropped that way. Module-level `X.p = Y` assignments with identifiers on both sides (`Table.DataCell = DataCell`) go to `ci_ts_static_props`.

Phase 2 resolves TypeScript sites in memory from `ci_ts_bindings`, not through the Java/Kotlin lookup (`insertTsCallEdges` in `src/indexer/ts-call-resolver.ts`). The chain's first identifier is the file's import binding of that name (resolution `static`), else a top-level function or class of the same file (`local`); TypeScript has no implicit `this`, so a receiverless call never looks in the caller's class. Each further step from a module (a namespace) takes the name the module exports, so `<Nav.Alert>`, `Utils.dato.f()` and `Api.Behandlinger.behandling.hentBehandling()` resolve through barrels that re-export namespaces. A step from a symbol resolves only through a static property assignment in the symbol's file to a top-level function or class of that file (`<Nav.Table.DataCell>` → `DataCell`); otherwise the site stays unresolved and never falls back to a prefix of its chain (no edge to `Table`). Any step makes the resolution `chain`. `this.m()` resolves to the method or arrow field `m` declared directly in the caller's class (`local`), a static one when the caller is static (`static` keyword) and an instance one when it is not, only where `this` is that class: in a method, accessor, constructor or arrow field of a class declaration, or an arrow inside one. It stays unresolved where something else binds `this`: an object literal's method (stored as a local symbol, so never a class member, also inside a class field initializer), a non-arrow `function` or generator, a method of a class expression or abstract class, a plain field initializer and a static block (no member of the class owns their calls). An inherited `m` does not resolve. Two sites on one line reaching one target give one edge tagged `static`, else `local`, else `chain`. The end must be a function, method or class. Unresolved: a head that a parameter or local declaration around the call declares (`setX()` from `useState`, a callback prop), calls on any other variable or expression (no type inference), package imports (React, redux, `@navikt/ds-react`) and vite aliases, members of a class reached by name (`Foo.bar()` without a static property assignment), and `new X()`. TypeScript `extends`/`implements` is not read. The index log prints the TypeScript site count with resolved sites by resolution and unresolved ones by reason.

What `symbol_context` and `impact` give for TypeScript: the callers are the functions, methods and class-field arrows that call or render the symbol through an import, a namespace chain or the same file, from the top-level functions and class members of any file, test files' top-level helpers included. Callers in module-level code and in test `describe`/`it` callbacks are missing, as are calls through a variable, a destructured value or a prop.

```mermaid
flowchart TD
    subgraph "Phase 1: Symbols"
        A[Walk repo] --> B[Filter by extension + hash]
        B --> C{File changed?}
        C -->|No| D[Skip]
        C -->|Yes| E[Parse with Tree-sitter]
        E --> F[Extract symbols]
        F --> G[Store in ci_symbols]
        F --> H[Store imports in ci_import_map]
        F --> T[Store TS imports/exports in ci_ts_imports + ci_ts_exports]
        E --> J[Extract call expressions, JSX uses + inheritance]
        J --> P[Store in ci_call_sites + ci_inheritance_refs + ci_ts_static_props]
    end

    subgraph "Phase 2: Edges (whole repo)"
        G --> I[Resolve imports → edges]
        H --> I
        T --> U[Rebuild ci_ts_bindings]
        U --> K
        P --> K[Rebuild inheritance edges]
        K --> R[Rebuild overrides edges]
        R --> L[Rebuild call edges; TS calls through ci_ts_bindings]
        I --> M[Store in ci_edges]
        L --> M
    end

    subgraph "Phase 3: Embeddings"
        G --> N[Generate 384-dim vectors]
        N --> O[Store in ci_symbols.embedding]
    end
```

### Database schema

```mermaid
erDiagram
    ci_repos ||--o{ ci_files : contains
    ci_files ||--o{ ci_symbols : defines
    ci_files ||--o{ ci_import_map : imports
    ci_files ||--o{ ci_ts_imports : imports
    ci_files ||--o{ ci_ts_exports : exports
    ci_files ||--o{ ci_ts_bindings : binds
    ci_symbols ||--o{ ci_ts_bindings : target
    ci_files ||--o{ ci_ts_static_props : assigns
    ci_files ||--o{ ci_call_sites : contains
    ci_files ||--o{ ci_inheritance_refs : contains
    ci_symbols ||--o{ ci_call_sites : calls_from
    ci_symbols ||--o{ ci_inheritance_refs : declares
    ci_symbols ||--o{ ci_symbols : parent
    ci_symbols ||--o{ ci_edges : source
    ci_symbols ||--o{ ci_edges : target
    ci_symbols ||--o{ ci_class_ancestors : class

    ci_repos {
        uuid id PK
        text name UK
        text path
        text last_commit
        int extractor_version
        timestamptz indexed_at
    }

    ci_files {
        uuid id PK
        uuid repo_id FK
        text path
        text language
        text content_hash
        text package_name
    }

    ci_symbols {
        uuid id PK
        uuid file_id FK
        text name
        text qualified_name
        text kind
        uuid parent_id FK
        int start_line
        int end_line
        text signature
        text declared_type
        int min_params
        int max_params
        text_array param_types
        text_array param_names
        text extension_receiver
        text_array param_type_vars
        text_array type_params
        bool is_local
        vector embedding
        tsvector search_vector
    }

    ci_edges {
        uuid id PK
        uuid source_id FK
        uuid target_id FK
        text kind
        int line
        text resolution
        uuid receiver_class_id
    }

    ci_call_sites {
        uuid id PK
        uuid file_id FK
        uuid source_symbol_id FK
        text receiver
        text receiver_kind
        text receiver_type
        text method_name
        int arg_count
        text_array arg_types
        text_array arg_names
        text implicit_receiver_type
        uuid receiver_site_id
        bool is_navigation
        bool receiver_declared
        int line
    }

    ci_inheritance_refs {
        uuid id PK
        uuid file_id FK
        uuid source_symbol_id FK
        text kind
        text type_name
        text_array type_args
    }

    ci_class_ancestors {
        uuid repo_id FK
        uuid class_id FK
        uuid ancestor_id FK
    }

    ci_ts_imports {
        uuid id PK
        uuid file_id FK
        text local_name
        text imported_name
        text specifier
        int line
    }

    ci_ts_exports {
        uuid id PK
        uuid file_id FK
        text exported_name
        text local_name
        text specifier
        text imported_name
        bool wrapped
        int line
    }

    ci_ts_bindings {
        uuid file_id FK
        text role
        text name
        uuid target_symbol_id FK
        uuid target_file_id FK
    }

    ci_ts_static_props {
        uuid file_id FK
        text object_name
        text property_name
        text value_name
        int line
    }
```

Phase 2 runs whenever a file changed or was removed. It deletes every `calls`, `extends`, `implements` and `overrides` edge in the repo and rebuilds them from `ci_call_sites`, `ci_inheritance_refs` and the symbols, so an incremental reindex keeps edges from unchanged files into changed ones. It also rewrites `ci_class_ancestors` (each class with every ancestor, itself included), which `impact` reads for dispatch.

**Whole index or none.** Phases 1 and 2 are one transaction, together with the repo row, the content hashes and `last_commit`: the tools answer from the old index until the run commits, and a run that fails before the embeddings leaves the old index as it was. The transaction holds the repo's advisory lock, `pg_advisory_xact_lock(hashtext('yggdrasil:' || name))`, so two runs of one repo go one after the other; `bun run index` says so and waits. Phase 3 follows the commit without the lock, and a later run embeds what is missing.

After 50 and 500 changed files, and before the edges when at least 50 files changed, the run also runs `ANALYZE` on the `ci_*` tables: without statistics, the edge rebuild of a large first index can write temporary files until the disk is full. Postgres keeps the lock of that `ANALYZE` until the commit, so runs with 50 or more changed files wait for each other, also across repos (logged after 2 s). Smaller runs never wait for another repo's.

`impact`, `symbol_context`, `detect_changes`, `analyze_ticket` and `file_outline` each read one snapshot of the index (`inSnapshot` in `src/db/connection.ts`), so a run that commits in the middle of a call does not change its answer. `search` does not: it can miss a symbol that a run replaces while it searches.

A call site belongs to the outermost method, function or constructor whose source range contains it and that lies inside the innermost class, interface, enum or object containing the call. When no callable inside that container contains the call, as in a local class's field initializer or init block, the owner is the outermost callable inside the next container out. Calls inside an anonymous class, object expression, lambda or local function count for the host. Calls in a top-level class's field initializers, static or instance initializers and Kotlin `init` blocks, and in top-level property initializers, have no owner and are not stored.

At extraction, one pass over each file's AST keeps a stack of scopes, reading each scope's declarations once. A receiver that is a single identifier gets the declared type of the variable it names (`ci_call_sites.receiver_type`): the innermost of locals declared before the call (Java pattern variables and Kotlin destructuring included), enclosing parameters (an untyped lambda parameter or a Kotlin implicit `it` shadows with no type), then fields, properties and constructor properties of the enclosing classes; in a Kotlin property initializer or `init` block, the primary constructor's plain parameters too. `this.`, `this@Label.` (looked up in that class; a name the class does not declare may be inherited), `!!`, a nullable `?` and generic arguments are stripped first; a Kotlin `when (val x = …)` subject is in scope in the branches. A receiver typed with a type parameter takes its single bound, or no type. A name declared as a variable is never resolved as a class, even when it starts with an uppercase letter; a Kotlin `val x = mockk<T>()` (or `spyk`, `mock`, `spy`) is typed `T`. `ci_call_sites.receiver_declared` records whether anything in scope declares an identifier receiver, typed or not. A receiver that is itself a call (`a.b().c()`) or, in Kotlin, a navigation `a.b` (`a.b.c()`) points at that step through `receiver_site_id`; a navigation step is stored as its own row (`is_navigation`, `method_name` = `b`) only to type the call on it, and never becomes an edge. Each argument gets a type when cheap and certain (`arg_types`: a typed identifier, `this`, a literal, a constructor call), each Kotlin named argument its name (`arg_names`), and a receiverless call inside a Kotlin `with(x)`, `x.apply` or `x.run` lambda the declared type of `x` (`implicit_receiver_type`).

The rebuild resolves each type name (supertype, class-name receiver, receiver type, extension receiver) to one class: a member type of an enclosing class or of one of its supertypes (the innermost class first, its own member types before inherited ones; Java and Kotlin both let a member type shadow imports), an explicit import (alias included), the same package, a wildcard import, then the name as a qualified name. An explicit import of a class outside the repo resolves to nothing. A call then looks for a method of its name in groups of lookup classes, and the first group with a candidate that the known argument types do not rule out wins (else the first group with a candidate): the `with`/`apply`/`run` receiver; the receiver's class, or for a receiverless or `this` call the caller's class; then, for a receiverless call, each lexically enclosing class outward. Each lookup class contributes every method of its `extends`/`implements` hierarchy whose parameter range (`min_params`..`max_params`, open for a vararg) admits the argument count (named arguments count; a spread admits every overload), minus methods overridden in a subclass of their owner and `private` methods outside their own top-level class (or file, for a top-level function). A call without a member match resolves to an imported, same-package or wildcard-imported top-level function or static import; an extension function when its receiver class is in the hierarchy of the call's receiver, or for a receiverless call, of a lookup class or the caller's own extension receiver, or when it is the only reachable extension function of that name (lambda receivers such as DSL builders are not modelled; of several, none is picked). Among several candidates, the known argument types and names keep the overloads whose parameters fit (equal simple names, boxed twins equal, a Java integer literal widens to `long`/`float`/`double` and a Kotlin one fits any integer type, a subclass fits its supertype, a type-parameter argument is its bound); a parameter that certainly fits beats one that only may, and a specific parameter beats `Object`/`Any` only when a known argument certainly fits it. When none fits, all keep their edges. Among Java overloads, javac's phases decide: varargs only when a fixed-arity method certainly applies, with a known type (or the method's own unbounded type parameter) at every argument; a parameter of unknown type, such as an array or a class type parameter the receiver binds, never hides a vararg. A method's own type parameter with one bound is stored as that bound. Stored types fold boxed twins, so where a boxed type would change javac's pick (an `Integer` argument picks `a(Object)` over `a(int)`; `b(1)` cannot call `b(Long)`), both overloads keep their edges. Kotlin never widens a primitive. A type parameter, a vararg, `Object`/`Any` or an implemented external interface never outranks a parameter that only may apply; a repo class or an external superclass on the argument's superclass line does (a Java interface's extended interfaces are no such line).

An `overrides` edge runs from each method to every ancestor method of the same name and signature over the whole `extends`/`implements` closure, ancestors that do not declare it skipped. A signature matches on the extension receiver, the parameter count (so a Kotlin default parameter does not matter) and the type at each position where both are known, with Kotlin's `Any`/`Mutable*` twins equal to Java's `Object`/`List`/…; an ancestor parameter typed with its class's type parameter takes the type argument the clauses bind (`FooRepo implements Repo<Foo>`: `T` is `Foo`, also through an intermediate `AbstractRepo<E> implements Repo<E>`). Constructors, static methods (Kotlin companion members included), private methods, and functions declared inside a callable, object literal or anonymous class never override.

`super.foo()` resolves through the superclass's hierarchy (Java: never the class's own `implements` list), in Kotlin else through the implemented interfaces (a default method); `super<I>.foo()` and Java `I.super.foo()` through `I`; `super` inside an object literal or anonymous class through its single supertype, and without a single one it gets no edge. Kotlin `class X : I by impl` is an `implements` edge.

After every other call, two receiver kinds resolve through a symbol's `declared_type`, read in the declaring file (its imports, package and member types): a chain, through each target its receiver step resolved to (a method's return type; for a navigation step, a member property's type or a Java getter `getB()`'s return type), stopping after one hop; and an identifier nothing in the file's scope declares, through the nearest non-private property of that name in the caller class's supertypes (an inherited `lateinit var` in a base test class). A property declared inside a callable, `init` block, lambda or object literal is never a member property. Each class a receiver step resolved to narrows its own candidates, and all of them keep their edges.

Each `calls` edge records how it resolved in `ci_edges.resolution`: `local` (no receiver or `this`), `static` (a class name), `typed` (a variable, inherited property or scope-function receiver with a declared type), `chain` (a one-hop chain) or `super`; for TypeScript, `static` is an import, `local` the same file or `this`, and `chain` a namespace or static-property step. Two calls on one line to one target keep the strongest (`typed`, `static`, `local`, `chain`, then `super`). `ci_edges.receiver_class_id` holds the class the call was looked up in (the receiver's static type), NULL when the calls on that line disagree or for a top-level or extension function. `resolution` and `receiver_class_id` are NULL for `extends`, `implements`, `overrides` and `imports` edges. Other receivers produce no edge.

#### Known limits

These calls produce no edge, or an edge only by the rules above:

- Chains of more than one hop (`a.b().c().d()`: `d` has no edge), and steps whose declared type is generic (`List<Foo>`), outside the repo or not written in the source (an inferred return type).
- Kotlin constructor properties (`class Behandling(val fagsak: Fagsak)`) and Java fields are not symbols, so `behandling.fagsak.x()` stops at `fagsak`.
- Locals with an inferred type other than a constructor call, a literal or a mock factory (`val x = repo.hent()`).
- Kotlin extension functions beyond the receiver-class rule, and extension functions on a chain or inherited receiver.
- Receivers inside `apply`/`let`/`with`/`also` lambdas beyond the `with`/`apply`/`run` implicit-receiver rule; `it` is untyped.
- Method references (`Foo::bar`), constructor calls and reflection. (Java static imports, explicit and wildcard, resolve.)
- Argument types of chains and other expressions are unknown, so overloads of the same arity called with them all keep their edges.
- A chain on an inherited-property receiver (`service.hent().x()` with `service` from a base class), an inner class reaching its outer class's inherited property, and `fagsak.bruker.x()` with an inherited head (two derived hops), stop at the first hop; so does `Obj.prop.call()` on a Kotlin `object`.
- A navigation step never emits an edge, so `impact(JavaClass.getFagsak)` misses Kotlin `x.fagsak` callers.
- Folded boxed twins can keep an extra overload at an otherwise-equal position in a multi-argument call (`p(Object, int)` and `p(String, Integer)` with `p("s", intVar)`), and Kotlin nullability is dropped (`f(Foo)` and `f(Any?)` with a `Foo?` argument keeps only `f(Foo)`).
- Several explicitly imported same-name functions from different owners: the function step keeps one owner per site, tie-broken by owner id, which may be the wrong one.

Dispatch in `impact` over-approximates for concrete seeds: `impact(Base.bar)` lists every subclass override with `edge_kind` `overrides`, which is right for an interface or abstract method and noise for a concrete one that subclasses rarely change in step.

When `ci_repos.extractor_version` differs from `EXTRACTOR_VERSION` in `src/indexer/index.ts`, a plain `bun run index` re-extracts every file, as with `--full`. Bump the constant whenever extraction output changes. The re-extract drops every embedding of the repo, so with `--no-embed` semantic search stays dead until you run `bun run embed`.

### MCP tools

The server exposes 10 tools over streamable HTTP on port 9130:

| Tool | Description | Example use |
|------|-------------|-------------|
| `search` | Hybrid search (FTS + semantic + name match via RRF). A result from a github.com repo carries `commit` and `github_url` (the commit its lines were indexed from). Optional `trace` arg attaches a trace pointer URL — see [Tracing](#tracing). | "Find code related to payment processing" |
| `symbol_context` | 360-degree view of a symbol: callers, callees, inheritance, and for a method the ancestor methods it overrides (`overrides`) and its implementations (`overridden_by`). The symbol and each neighbour from a github.com repo carry `commit` and `github_url`. Takes a qualified name, a short name and `line`, and answers for every overload: see [Names and overloads](#names-and-overloads). | "What calls this method? What does it extend?" |
| `impact` | Blast radius — what breaks if this symbol changes? Each result is tagged with an `archetype` (controller/service/mapper/dto/entity/repository/test/…) so an agent can filter the noise with `archetype_exclude`, and carries the `edge_kind` and `resolution` (`local`/`static`/`typed`/`chain`/`super`, `null` for other kinds) of the edge that reached it. Dispatch: `impact(FooImpl.bar)` also lists the callers of every `Foo.bar` it overrides, as `calls` with `via` naming `Foo.bar`; `impact(Foo.bar)` lists each implementation once with `edge_kind` `overrides`, then its callers. A dispatched call is kept only when the method's class (or a subclass of it) can be the call's receiver type, `super` calls never dispatch, and the changed symbol never lists itself. Ordered by confidence, depth, qualified name and file. Takes the same names and `line` as `symbol_context`: see [Names and overloads](#names-and-overloads). Java and Kotlin constructor calls (`new Foo()`, `Foo()`) are not in the graph: a constructor's own name gives 0, and its class shows who imports or extends it, not who creates one; `search_pattern` finds those. Optional `trace` arg. | "If I change Behandling, what's affected? (excluding tests and controllers)" |
| `detect_changes` | Map a git diff to changed symbols and the callers of each (archetype, `edge_kind` and `resolution` per entry; calls/overrides sort above imports). See [detect_changes](#detect_changes). Optional `trace` arg. | "Who calls what this PR changes?" |
| `analyze_ticket` | One round-trip orchestration over `search` → `symbol_context` → `impact` per top candidate. Returns ticket → top symbols + caller/callee/inheritance + blast radius (archetype-tagged) + affected tests. `callers` holds the direct callers, then the callers that reach the symbol by dispatch, with `via`. | "Analyze this Jira ticket and tell me what to touch" |
| `file_outline` | All symbols in a file with hierarchy and signatures | "Show me the structure of this file" |
| `read_source` | Read source code of an indexed file with line numbers. For a repo whose `origin` is a github.com https URL, the answer opens with `commit:` (the working tree's `git rev-parse HEAD`) and `github_url:` lines. `end_line` is clamped to the file's last line; a `start_line` past it, or an `end_line` before `start_line`, gets a one-line error with no link. A fractional line number is refused as an invalid argument. Says so when the repo's tree is missing on the server. | "Show me lines 30-60 of BehandlingService.java" |
| `list_repos` | List all indexed repositories with metadata; with a repo sync, each listed repo also carries its `sync` state (a repo whose first clone failed appears with `sync` only) | "What repos are indexed?" |
| `search_pattern` | Text/regex search across indexed source files (delegates to ripgrep). Repos whose tree is missing on the server are named in `missing_trees`. Optional `trace` arg. | "Find all uses of `BigDecimal.ZERO`" |
| `list_files` | List files in an indexed repo, filterable by directory and glob | "What `.kt` files live under `service/`?" |

Each tool with a `repo` argument answers a repo that is not indexed with an MCP error (`isError: true`). A missing file or source tree, a refused path or line range, a `line` where no overload starts, a bad ref and a broken search pattern are errors too. "No symbol found", "No matches found" and `candidates` are answers, not errors.

### Names and overloads

`symbol_context` and `impact` read `qualified_name` in the same way:

1. The symbols with exactly that qualified name. If there are none, those whose qualified name ends with it at a `.` or `/`; if there are none either, those whose name is its last `.`-segment. All within `repo`, when it is given.
2. A constructor whose class is also a match is left out (Java `p.Svc` and `p.Svc.Svc` both end with `Svc`), so a class name answers with the class.
3. Symbols with the same qualified name in the same repo are one answer. Overloads share a name. So do, for example, a property and a function of one class, same-named local variables, and top-level declarations of one package in several files; the answer calls them all `overloads`.
4. Several names, or one name in several repos, give `{ candidates, total, note }` and nothing else: at most 10, by repo, path and line, each with `qualified_name`, `kind`, `file`, `lines`, a link and the number of `overloads`. The note says how to choose one: with its `qualified_name`, and `repo` when that name is in several repos. A query with a `.` that matches by its last segment only always gives candidates, and the note says that they were found by its last part alone: `WrongClass.getData` never answers for another class.

When one symbol has the name, the answer is about that symbol. When several share it, the answer joins them:

```jsonc
// impact
{
  "symbol": { "name": "getData", /* the first overload */ },
  "overloads": [
    { "n": 1, "kind": "function", "file": "melosys-api/…/Prosessinstans.kt", "line": 70, "signature": "…", "affected": 0 },
    { "n": 2, "kind": "function", "file": "melosys-api/…/Prosessinstans.kt", "line": 77, "signature": "…", "affected": 353 }
  ],
  "affected_total": 432,      // different symbols; the overloads' own counts overlap
  "archetype_counts": { /* over the joined list */ },
  "affected": [ { /* an entry */ "overloads": [2, 5] } ]   // the n of each overload that reaches it
}
```

The overloads themselves are not in `affected` and not counted, also when one calls another. An entry that several overloads reach is kept once, with the depth, confidence, edge kind, resolution and `via` of one path: each overload's shortest path to it is taken, and of those the strongest is shown (any other edge before an import, then by confidence). All counts are taken before `archetype_exclude`.

In `symbol_context`, `overloads` has `callers`, the number of different symbols that call it, and each row in `callers`, `callees` and the other lists has `overload`, the `n` it belongs to. Calls between overloads are listed.

`line` keeps only the overloads that start on that line, in any file. When that is one, the answer is the one for a single symbol. When several start on the same line, also in different files, the answer is still a joined one, and no argument separates them. With `line` the answer also holds the other overloads that call those it kept, so `impact` can list more than their count in the joined answer.

### detect_changes

For a PR review, index the PR's base and pass `ref: "<base>...<head>"`. The callers of what a PR changes live on the base, and a method the PR adds has no callers yet.

| `ref` | Base | Head |
|---|---|---|
| none | `HEAD` (the empty tree in a repo without commits) | working tree, staged and unstaged |
| `a` or `:/text` | `a` | working tree |
| `a..b` | `a` | `b` |
| `a...b` | `git merge-base a b` | `b` |
| `X^!` | `X^` | `X` |
| `X^-n` | `X^n` (`n` defaults to 1) | `X` |

An omitted side of a range is `HEAD`. A ref that git cannot resolve returns an error, and so does a flag-style ref such as `--cached` or `-R`. Renames are always detected, whatever `diff.renames` says.

`side` selects which hunk lines are matched against the index:

- `base` (review mode): old-side ranges, keyed on the `---` path. Renames resolve on the old path; added files have no base symbols. An insertion-only hunk (`@@ -N,0 …`) flags a symbol only when it contains both line N and line N+1, so code inserted inside a method body flags that method, and code inserted between two methods flags neither. The exception is lines inserted directly above a symbol that the head file shows as part of its declaration (annotations, modifiers): they flag that symbol. This exception needs a parsed head file, so it applies to Java and Kotlin only.
- `head`: new-side lines, keyed on the `+++` path. A deletion-only hunk contributes its old-side line numbers instead. Symbols are selected by one bounding range per file, from its first to its last touched line, so a symbol between two hunks is flagged too.

When you omit `side`, it is `base` for a two-sided ref (`a..b`, `a...b`, `X^!`, `X^-n`) when `ci_repos.last_commit` equals the resolved base, otherwise `head`. A single ref `a` diffs `a` against the working tree: it is `base` when `last_commit` equals `a` and the checked-out `HEAD` differs from `last_commit` (the index was built at `a` before a checkout), otherwise `head`, since the index may hold working-tree edits. No ref is always `head`. The commit can match while the content does not, for example an index built on a dirty tree at `a` whose edits were committed afterwards, so the content hashes in `ci_files` of the diff's files are compared with the base blobs and the head content: when any differs from the base and all of them match the head, the automatic `base` becomes `head`; when the content matches neither side, `base` stays. An automatic `head` never becomes `base`. `warnings` reports an index whose commit differs from the side being matched (for a working-tree head, a `last_commit` other than the checked-out `HEAD`), or one at the base commit whose content differs from the base. When the index holds the matched side's content for every changed file it indexes (at least one), no warning is given. The content check runs on every call, also with an explicit `side`: one query per side, then one read per indexed changed file per side, one after another (`git cat-file --filters` for a commit, the file itself for a working-tree head).

The container rule decides whether a class, interface, enum or object a change falls in stays in `changedSymbols` or moves to `droppedContainers`. Each hit inside a container (with `side: "base"`: a changed or deleted base line, an insertion point, and the inserted or replacing lines read from the head file; with `side: "head"`: a touched line in the head file) is classified by the tree-sitter node of the class body it falls in, and `keptContainers` names the kind that kept each container:

| Hit in | Kind | Keeps the container |
|---|---|---|
| The header: annotations, modifiers, name, type parameters, supertypes, the primary constructor, the `{` line | `header` | yes |
| A stored property (initializer or delegate, or no accessor), a Java field or interface constant, its initializer and annotations; an `init`, `static` or instance initializer block; a Kotlin secondary constructor; an enum entry | `state` | yes |
| A function or method without a body (abstract or interface member) | `contract` | yes |
| A named class-body node the rule does not list: a Kotlin `type_alias`, a Java record's compact constructor, a nested Java annotation type, a parse error that tree-sitter leaves as a class-body `ERROR` node | `unknown` | yes |
| Without a node to classify: in a file it cannot parse (not Java or Kotlin, or the content is unreadable), or when the parsed file has no container node at the indexed lines (the index holds other content than the file read), any line that no indexed child other than a field or property covers; an insertion point that falls in no such child. Head-file lines are then not read. | `unknown` | yes |
| A method or function with a body (a block or `= expression`), a Java constructor (not a record's compact constructor), a nested class, interface, enum, record or object, a computed property (accessor, no initializer); without a node to classify, a line inside an indexed child other than a field or property | `member` | no |
| A comment; a line that no named node covers: a blank line, the closing `}`, a lone `;` | `comment`, `blank` | no |

A parse error that is not a class-body `ERROR` node changes the tree instead: its text can end up inside a neighbouring node, which then classifies it, or the container node no longer spans the indexed lines, which falls back to the row "Without a node to classify".

On the base side, an insertion inside a node counts as an edit of that node. An insertion between members is classified by the lines it adds, read in the head file's container with the same name path (`Outer.Inner`), so an inserted field keeps the container, and an inserted method, computed property, nested class or comment does not. The lookup takes the first container with that path, so it misses after a rename of the container or an enclosing one, and takes the first of two containers that share a path (two local classes of one name). Lines inserted directly above a symbol that the head file shows as part of its declaration (annotations, modifiers) count as a hit on the symbol's first line. A companion object is read as part of its class: its `companion object {` line counts as `header`, its members as the class's members.

Floor: when every symbol a file's hits overlap is a dropped container, the innermost container of each hit stays, with `reason: "floor"`. A change the rule attributes to no member, such as a comment edit or an inserted method, does not erase the file's blast radius. A KDoc outside every symbol (above the class) hits nothing.

With `side: "head"`, the rule classifies each file's touched lines in the head file. Known limitation: a deletion-only hunk contributes its old-side line numbers, which the rule reads in the head file, so a deletion can classify, and flag, a symbol that sits at those line numbers in the head file. A `val` or field declared inside a method, function or constructor is not reported as a changed symbol.

Each changed symbol's blast radius is computed by id, so overloads do not share callers. An affected symbol reached from several changed symbols appears once: it keeps the best edge by a total order (any edge kind above imports, then confidence; calls, overrides, extends, implements; depth; resolution; a direct edge before one `via` an ancestor; qualified name; id), so the result does not depend on the order of the changed symbols, and `changed_symbols` lists every changed symbol that reaches it.

### Search algorithm

```mermaid
flowchart LR
    Q[Query] --> FTS[Full-text search]
    Q --> SEM[Semantic search]
    Q --> NAME[Name matching]
    
    FTS --> RRF[Reciprocal Rank Fusion]
    SEM --> RRF
    NAME --> RRF
    
    RRF --> BOOST[Kind boost]
    BOOST --> RESULTS[Top-K results]

    style RRF fill:#f9f,stroke:#333
```

Each search channel returns candidates ranked independently. RRF merges them with:
- FTS weight: 1.0
- Semantic weight: 1.0
- Name match weight: 1.5 (case-sensitive exact gets rank 1.0)

Then a kind-based boost is applied: classes/interfaces get 1.5x, properties get 0.7x.

## Tracing

Four pipeline tools (`search`, `impact`, `search_pattern`, `detect_changes`) can emit a structured trace of their internal funnel so an orchestrator (e.g. [Muninn](../muninn)) can render a per-tool panel showing exactly what got filtered where.

The trace is delivered out-of-band: the tool result still carries the normal JSON output, plus a single trailing line:

```
yggdrasil-trace-url: http://127.0.0.1:9130/api/trace/<id>
```

The orchestrator parses the URL, fetches `GET /api/trace/<id>`, and pins the JSON to its tool span. The trace itself stays in an in-memory TTL store (10 min default), so the tool result text remains small (~80 bytes overhead) and never blows past MCP output-size limits.

### Per-tool trace coverage

| Tool | Traced? | Why |
|------|---------|-----|
| `search` | yes | Hybrid retrieval pipeline — FTS / semantic / name → RRF → final |
| `impact` | yes | BFS hop counts, confidence buckets, top results |
| `search_pattern` | yes | rg invocation, per-repo match counts, pre-trim totals |
| `detect_changes` | yes | Side and resolved base/head, warnings, diff stats, per-file symbol extraction, dropped containers, blast radius per changed symbol, affected count per edge kind |
| `symbol_context`, `read_source`, `file_outline`, `list_files`, `list_repos` | no | Single-step deterministic queries; nothing meaningful to surface |

### Enabling traces

Both env vars must be set on the server process:

```bash
YGGDRASIL_TRACE_POINTER=1 YGGDRASIL_TRACE_DEFAULT=1 bun run dev
```

- `YGGDRASIL_TRACE_POINTER=1` is the master switch — without it, the `trace` arg and `YGGDRASIL_TRACE_DEFAULT` are no-ops (zero overhead).
- `YGGDRASIL_TRACE_DEFAULT=1` records a trace on every traced call. Drop it if you want callers to opt in per-call via the `trace: true` arg instead.
- `YGGDRASIL_TRACE_TTL_SECONDS` (default `600`) controls how long a trace is fetchable before it's evicted.

### Trace schema (v1)

`TraceV1` is a discriminated union over per-tool variants plus a generic escape hatch:

```ts
type TraceV1 =
  | TraceSearchV1          // tool: "search"
  | TraceImpactV1          // tool: "impact"
  | TracePatternV1         // tool: "search_pattern"
  | TraceDetectChangesV1   // tool: "detect_changes"
  | TraceGenericV1;        // shape: "generic" — for tools without a typed variant
```

The discriminator is `tool` for typed variants; `TraceGenericV1` carries a separate `shape: "generic"` field so consumers can narrow cleanly. The `tool` field is the bare yggdrasil tool name (`"search"`, `"impact"`, …), not the MCP-prefixed form (`"mcp__yggdrasil__search"` / `"yggdrasil-search"`).

Example `TraceSearchV1`:

```jsonc
{
  "schemaVersion": 1,
  "tool": "search",
  "query": { "raw": "BehandlingService", "filters": { "repo": "melosys-api" } },
  "candidates": [{
    "symbolId": "...",
    "qualifiedName": "no.nav.melosys.service.BehandlingService",
    "kind": "class",
    "stages": {
      "fts":      { "rank": 1, "score": 0.42 },
      "semantic": { "rank": 3, "score": 0.88 },
      "name":     { "rank": 1, "score": 1.0 },
      "rrf":      { "rank": 1, "score": 0.033 },
      "final":    { "rank": 1, "score": 0.05 }
    }
  }],
  "timingsMs": { "embedding": 12, "fts": 8, "semantic": 14, "name": 3, "rrf": 1, "total": 38 }
}
```

Example `TraceImpactV1`:

```jsonc
{
  "schemaVersion": 1,
  "tool": "impact",
  "query": { "qualifiedName": "com.foo.Bar.baz", "repo": "melosys-api", "maxDepth": 3 },
  "start": { "symbolId": "...", "qualifiedName": "com.foo.Bar.baz", "kind": "method" },
  "hops": [{ "depth": 0, "candidateCount": 12 }, { "depth": 1, "candidateCount": 5 }],
  "confidenceBuckets": [
    { "min": 0.8, "max": 1.0, "count": 8 },
    { "min": 0.6, "max": 0.8, "count": 4 }
  ],
  "finalCount": 17,
  "topResults": [/* up to 20 entries */],
  "timingsMs": { "lookup": 12, "traversal": 80, "scoring": 4, "total": 98 }
}
```

See `src/tracing/trace.ts` for the full schema of each variant.

### `GET /api/trace/<id>`

| Status | Body | When |
|--------|------|------|
| 200 | The trace JSON | Trace exists and TTL hasn't expired |
| 404 | `{"detail": "trace not found or expired"}` | Unknown id, or evicted |

Reads are non-consumptive — fetching the same id twice within the TTL returns the same trace, so retries are safe.

## Performance

Tested on the Melosys multi-repo stack:

| Metric | melosys-api | melosys-eessi |
|--------|-------------|---------------|
| Source files | 1,993 | 529 |
| Symbols extracted | 26,505 | 4,239 |
| Import edges | 23,866 | 2,747 |
| Extends/implements edges | 415 | ~90 |
| Full index time | ~8s | ~10s |
| Incremental (no changes) | 485ms | — |
| Embedding generation | ~5 min (30K symbols) | — |

### Evaluating call resolution

`bun run eval:callers [fixture.json] [--repo <name>]` scores incoming callers against an IntelliJ oracle. The default fixture is `eval/fixtures/melosys-api-callers.json`. `--repo` (or `YGGDRASIL_EVAL_REPO`) scores an indexed repo of another name than the fixture's `repo`, such as a throwaway index of the same commit.

1. To capture the fixture, open the repo in IntelliJ and use an agent with the JetBrains MCP. For each eval method, call `analyze_calls` with `INCOMING_CALLS` and `depth: 1`, and write the result as JSON:

   ```json
   { "repo": "melosys-api", "commit": "<sha>", "captured": "<date>", "source": "intellij analyze_calls",
     "symbols": [ { "qualified_name": "no.nav.Foo.bar", "intellij_signature": "bar(Baz)", "file": "<repo-relative path>",
                    "callers": [ { "signature": "Caller.method(Baz)", "file": "<repo-relative path>", "usages": 1 } ] } ] }
   ```

2. Index the repo at the same commit, then run `bun run eval:callers`.

The report scores the depth-1 `impact` result, with raw incoming `calls` edges as a second column. It matches each fixture symbol to one overload by file, parameter count, then the IntelliJ parameter types against `ci_symbols.param_types`; only when that leaves several does it score their union, with a note. It matches a caller by file path and method name, and splits production callers from test callers (`/src/test/`). Callers that are not functions, such as property initializers, are excluded and counted. The script warns when the index's `last_commit` differs from the fixture's `commit`. It exits 0 after a report, whatever the scores, and when no fixture exists; it exits 1 on a malformed fixture, a repo that is not indexed, or a database error.

#### TypeScript callers

`bun run eval:ts-callers [fixture.json] [--repo <name>]` scores TypeScript callers against the TypeScript compiler's language service. The default fixture, `eval/fixtures/melosys-web-callers.json`, was built at melosys-web `ff132e167` with `bun scripts/build-ts-callers-fixture.ts <repo-path>` (`--out`, `--repo`, `--seed`). The builder loads every file yggdrasil indexes into a language service with no `node_modules` (package imports stay unresolved, relative ones resolve) and picks 40 symbols with a fixed seed: 10 hooks, 10 components (3 reached as `<Nav.X>`, 2 wrapped by a default `connect(…)(X)`/`connector(X)`), 10 functions reached as `Api.X.f` or `Utils.x.f`, and 10 other functions or class methods, each with at least one production caller. A symbol's expected callers are its `findReferences` hits in call position or as a JSX opening or self-closing tag in non-test files (`*.test.*`, `*.spec.*`), keyed by (file, owner); for a wrapped component, the default export's hits are added. The owner follows the stored rule (`scripts/ts-oracle.ts`), and hits with no owner are listed apart in the fixture. The eval runs the real `symbol_context` handler for each symbol and prints recall and precision overall and per group, then every miss and false positive.

## Tests

```bash
bun run typecheck                          # src/ and scripts/
bun test                                   # tests that need no database schema
YGGDRASIL_INTEGRATION_TESTS=1 bun test     # also the integration tests
```

The integration tests write to the database in `DATABASE_URL` and create and drop databases on its server, so point it at a throwaway Postgres with pgvector that `bun run db:migrate` has run on. Tests also need `rg` and `git` on the path.

`YGGDRASIL_REAL_INDEX_TESTS=1` turns on 4 more tests, in `tests/archetype.integration.test.ts` and `tests/hybrid-search.integration.test.ts`. They only read, and need a database that holds an index of melosys-api with embeddings.

`bun run check:stability <database-url> <repo-path> <qualified-name>` polls `impact` on one symbol while a copy of the repo is indexed twice (one changed file, then in full). It exits 1 when an answer is neither the one before the run nor the one after it (for a name that several overloads share, their list and counts, the total and each entry's overloads are compared too), when a run indexed no files or ended before any answer came back, and on any other error. When a run itself changes the answer, the difference is printed and is not a failure. Give it an empty, migrated throwaway database, with the URL written plainly as `postgresql://user:password@host:port/database` and special characters in the user and the password percent-encoded. It refuses (exit 2) any other form, the shared default, the databases `DATABASE_URL` and `DB_URL` name, and a database that holds other repos. It deletes its repo and its copy, or says what it left behind, also when SIGINT (Ctrl-C), SIGTERM or SIGHUP ends it; it then exits 130, 143 or 129. A further signal during the clean-up, which takes seconds at most, changes nothing.

CI (`.github/workflows/ci.yml`) runs the type check and the integration tests on every pull request and every push to main, without the 4 real-index tests.

## Configuration

### repos.json

```json
[
  {
    "name": "melosys-api",
    "path": "/Users/rune/source/nav/melosys-api",
    "languages": ["java", "kotlin"],
    "exclude": ["**/build/**", "**/target/**"]
  }
]
```

### Environment

| Variable | Default | Description |
|----------|---------|-------------|
| `DATABASE_URL` | `postgresql://muninn:muninn@127.0.0.1:5435/muninn` | Postgres connection (requires pgvector). Must start with `postgres://` or `postgresql://`; anything else is refused. `sslmode`, `sslcert`, `sslkey` and `sslrootcert` query parameters are read and turned into a TLS client config (the server and migrations log one `Database TLS:` line). |
| `DB_URL` | _(unset)_ | The name NAIS injects (`envVarPrefix: DB`). `bun run db:migrate` falls back to it when `DATABASE_URL` is unset; `scripts/nais-entrypoint.ts` copies it into `DATABASE_URL`. |
| `YGGDRASIL_DB_POOL_MAX` | `10` | Database connections per process, a whole number from 1 (anything else gives 10). An index run and each running tool call that reads a snapshot hold one. |
| `YGGDRASIL_PORT` | `9130` | MCP server port |
| `YGGDRASIL_HOST` | `127.0.0.1` | Address the server binds. Set `0.0.0.0` in a container. |
| `YGGDRASIL_OFFLINE_MODELS` | _(off)_ | Set to `1` to forbid model downloads: the embedding model must already be in the cache. |
| `YGGDRASIL_MODEL_CACHE` | `node_modules/@xenova/transformers/.cache/` | Directory the embedding model is cached in (and, offline, loaded from). |
| `EMBEDDING_MODEL` | `Xenova/multilingual-e5-small` | HuggingFace model ID (ONNX-compatible) |
| `EMBEDDING_DIMS` | `384` | Vector dimensions (must match model + DB column) |
| `YGGDRASIL_TRACE_POINTER` | _(off)_ | Set to `1` to enable trace pointer mode on the four traced tools (`search`, `impact`, `search_pattern`, `detect_changes`). Master switch — without it, the `trace` arg and `YGGDRASIL_TRACE_DEFAULT` are no-ops. |
| `YGGDRASIL_TRACE_DEFAULT` | _(off)_ | Set to `1` to record a trace on every traced call (no need for callers to pass `trace: true`). Requires `YGGDRASIL_TRACE_POINTER=1`. |
| `YGGDRASIL_TRACE_TTL_SECONDS` | `600` | How long stored traces live before eviction. |
| `YGGDRASIL_REPOS` | _(unset)_ | JSON list of repos the server clones and indexes itself: `[{"name": "melosys-eessi", "url": "https://github.com/navikt/melosys-eessi.git", "languages": ["java", "kotlin"], "exclude": ["**/build/**"]}]`. See [Repo sync](#repo-sync). |
| `YGGDRASIL_CLONE_DIR` | `/tmp/repos` | Where the repo sync clones to (`<dir>/<name>`). |
| `YGGDRASIL_SYNC_INTERVAL_SECONDS` | `600` | Pause between the end of one sync pass and the start of the next. |

The default embedding model supports Norwegian and other non-English identifiers. For English-only codebases, `Xenova/all-MiniLM-L6-v2` is faster. For code-optimized search, try `jinaai/jina-embeddings-v2-base-code` (768 dims — requires a schema change).

### HTTP endpoints

Besides `/mcp`: `GET /api/live` (liveness, touches nothing), `GET /api/ready` (readiness, latched: 503 `starting` or `database unreachable` until one `SELECT 1` on the server's pool has answered after boot and, with a [repo sync](#repo-sync), `listed repos not yet indexed` until every listed repo has settled once; then 200 for the life of the process with no further database query; a later database outage shows as tool errors, not an unready pod), `GET /health`, and `GET /api/trace/<id>`. A request to `/mcp` carrying an `mcp-session-id` the server does not know (expired, or from before a restart) gets 404, as the MCP spec says, so the client opens a new session. On SIGTERM, SIGINT (Ctrl-C) and SIGHUP (terminal closed, also under `nohup`) the server closes open connections, terminates running [repo sync](#repo-sync) git commands, ends the database pool (at most 5 s) and exits with 0, 130 and 129. The same or another of these signals more than 1 s later ends a shutdown that hangs at once, with exit code 1; a sooner one is ignored as a duplicate.

### Repo sync

With `YGGDRASIL_REPOS` set, the server process clones each listed repo and keeps its index current. An entry is refused (logged, listed under `repo_config_errors` in `/health`) unless its `name` matches `^[A-Za-z0-9._-]+$` and its `url` is `https://github.com/<owner>/<repo>.git`: public repos only, no credentials in the URL, no other host. Git runs with `GIT_TERMINAL_PROMPT=0` and no credential helper, so an anonymous clone of a private repo fails at once.

- **Boot:** each repo is cloned in full (history kept for `detect_changes`) into `<clone dir>/<name>`, then indexed incrementally: the database survives a restart, so only files whose content hash changed are re-extracted and only new symbols embedded.
- **Every interval:** `git ls-remote --symref origin HEAD` (so a changed default branch is followed), `git fetch origin refs/heads/<default branch>` and `git checkout --detach FETCH_HEAD`, then an incremental index. If updating an existing clone fails (a lock file left by a killed git, a broken tree), the repo is cloned afresh in the same pass; the old tree stays until the new clone is complete.
- **Timeouts:** a transfer slower than 1 KB/s for 60 s is aborted (`http.lowSpeedLimit`/`lowSpeedTime`), and each git command is terminated after 10 min (clone) or 3 min (anything else), so a hung repo settles as failed and the next one still runs. Waiting for the database at boot logs every 2 s without an answer.
- **Locking:** one run per repo at a time in the process; a repo that another session is indexing (it holds the [index run's lock](#indexing-pipeline)) is skipped until the next pass. A server whose `EXTRACTOR_VERSION` is lower than the one stored for a repo refuses to index it.
- **Readiness:** `/api/ready` also waits until every listed repo has settled once (indexed at its checkout's HEAD, or failed with a logged reason), then latches. A failed repo does not hold the pod unready; `/health` and `list_repos` show its state and reason.
- **Links:** `search` and `symbol_context` results (the symbol, its callers, callees and the other buckets, but not the entries in `overloads`) and the `candidates` of `symbol_context` and `impact` carry `commit` and `github_url` (`https://github.com/<owner>/<repo>/blob/<commit>/<path>#L<start>-L<end>`) for repos whose `origin` was a github.com https URL when they were indexed; other repos get neither. `commit` is the commit the symbol's file was extracted from (`ci_files.link_commit`: HEAD, for a file whose working-tree content is HEAD's), so a link never pairs lines with another commit: while a file differs from HEAD (an uncommitted edit, staged or not, or a file git does not track), its symbols carry no link. Untracked files elsewhere in the tree do not matter. The owner and repo are stored at index time, so links survive a missing source tree. A listed repo whose first clone failed is reported by `read_source` and `search_pattern` as a missing tree with the sync's reason.
- **Shutdown** (SIGTERM, SIGINT, SIGHUP) clears the sync timer and sends SIGTERM to the process group of each running git command, so git removes its lock files; an index run in flight commits if it can within 5 s, else its connection is cut and Postgres rolls it back. A git command that runs out of time gets the same SIGTERM, and SIGKILL 5 s later if git or a child of it still holds the output pipes; the server does not stay up to send that SIGKILL on shutdown.

An `EXTRACTOR_VERSION` bump re-extracts each repo from empty at boot, and the pod stays unready until that finishes.

### Container entrypoint

`bun scripts/nais-entrypoint.ts` is the one command a container runs: it adopts `DB_URL` as `DATABASE_URL`, runs `scripts/migrate.ts` (which holds a Postgres advisory lock across the pending list, so two pods rolling out together apply it once), refuses to start unless `schema_migrations` records every file in `db/migrations/` (`bun scripts/migrate.ts --check`), then starts the server. An empty database gets its whole schema on the first boot.

### MCP client configuration

Add to your agent's `.mcp.json`:

```json
{
  "mcpServers": {
    "yggdrasil": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:9130/mcp"
    }
  }
}
```

## Stack

- **Runtime:** Bun
- **Language:** TypeScript
- **Database:** PostgreSQL + pgvector
- **Parsing:** web-tree-sitter (WASM grammars for Java, Kotlin, TypeScript)
- **Embeddings:** Configurable (default: Xenova/multilingual-e5-small, 384 dims)
- **Protocol:** MCP (streamable HTTP, stateful sessions)

## Project structure

```
src/
├── indexer/
│   ├── index.ts              Orchestrator (incremental + full)
│   ├── file-walker.ts        Discover + hash source files
│   ├── parser.ts             Tree-sitter WASM setup
│   ├── symbol-extractor.ts   AST → symbols per language
│   ├── ast-utils.ts          Shared AST helpers
│   ├── import-resolver.ts    Resolve imports → edges; TS imports/exports → ci_ts_bindings
│   ├── call-graph.ts         Extract calls (receiver kind, receiver type, arg count) + inheritance
│   ├── ts-calls.ts           TypeScript call sites + JSX uses as member chains; static property assignments
│   ├── ts-call-resolver.ts   TypeScript calls edges through ci_ts_bindings
│   └── edge-resolver.ts      Store call sites; rebuild call/inheritance edges repo-wide
├── search/
│   ├── hybrid-search.ts      RRF over FTS + semantic + name
│   ├── lookup.ts             Name → symbols or candidates, for symbol_context and impact
│   ├── impact.ts             Blast radius (recursive CTE) + archetype tagging, joined over overloads
│   ├── affected.ts           Order and merge of several blast radii
│   ├── links.ts              commit + github_url on result rows
│   ├── archetype.ts          Name+path heuristics → archetype classification
│   ├── analyze-ticket.ts     Ticket → candidate symbols + context bundle
│   └── detect-changes.ts     Git diff → affected symbols
├── sync/
│   ├── repo-sync.ts          Clone/fetch the default branch, sync loop + settle state
│   └── from-env.ts           Build the sync from YGGDRASIL_REPOS
├── db/
│   ├── connection.ts         Postgres pool; `sql` follows inTransaction / inSnapshot
│   ├── repos.ts              ci_repos CRUD
│   ├── files.ts              ci_files CRUD
│   ├── symbols.ts            ci_symbols CRUD + vector ops
│   └── edges.ts              ci_edges CRUD + traversal
├── mcp/
│   └── server.ts             MCP streamable HTTP server
├── tracing/
│   ├── trace.ts              TraceV1 union + per-tool tracer classes
│   └── trace-store.ts        In-memory TTL trace store + pointer-line helper
├── github-links.ts           github.com blob links from a repo's origin remote
├── embeddings.ts             Xenova model wrapper
├── cli.ts                    CLI entry point
└── config.ts                 Repo config loader
```
