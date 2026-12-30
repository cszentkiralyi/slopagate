const Tool = require('./tool.js');
const path = require('node:path');

/* Plugin tools are plain objects registered via PluginContext.tools.register()
 * so plugins never touch the Tool class (which doesn't exist inside a SEA for
 * user plugins). PluginTool bridges one onto the Tool base for the Toolbox.
 *
 * Shape: { name, description, parameters?, readonly?, ttl?, nounPlural?,
 *          nounSingular?, handler(args, ctx), permissions?(args, ctx),
 *          normalize?(args, ctx), replaySummary?(args, ctx) } */
class PluginTool extends Tool {
  constructor(spec = {}) {
    // No harness here: a plugin tool's harness arrives per call, on the
    // ToolContext that Toolbox builds (spec.harness never existed — plugins
    // register plain specs, not instances). Reading this.harness on a plugin
    // tool would always be null.
    super();
    this.name = spec.name;
    this.description = spec.description;
    this.parameters = spec.parameters || {};
    this.readonly = !!spec.readonly;
    this.ttl = spec.ttl ?? 5;
    if (spec.nounPlural) this.nounPlural = spec.nounPlural;
    if (spec.nounSingular) this.nounSingular = spec.nounSingular;
    this.handler = spec.handler;
    /* The spec's optional hooks are stored privately and surfaced by the
     * public permissions()/normalize()/replaySummary() methods below. Copying
     * them onto the matching `*For` instance fields worked only by accident:
     * that shadows the base class's own hook, so a spec missing one silently
     * lost the base default instead of falling back to it. */
    if (typeof spec.permissions === 'function') this.#permissions = spec.permissions;
    if (typeof spec.normalize === 'function') this.#normalize = spec.normalize;
    if (typeof spec.replaySummary === 'function') this.#replaySummary = spec.replaySummary;
  }

  #permissions = null;
  #normalize = null;
  #replaySummary = null;

  /* Spec hook, else the base class default. permissions() returns the array
   * shape the callers expect, so a plugin returning a single object here is a
   * silent no-op — see the contract documented on Tool.permissions. */
  permissionsFor(args, context) {
    return this.#permissions ? this.#permissions(args, context) : super.permissionsFor(args, context);
  }

  normalizeFor(args, context) {
    return this.#normalize ? this.#normalize(args, context) : super.normalizeFor(args, context);
  }

  replaySummaryFor(args, context) {
    return this.#replaySummary ? this.#replaySummary(args, context) : super.replaySummaryFor(args, context);
  }

  /* Project-relative display path. Tools receive the same helper on their
   * ToolContext; this copy exists because Tool.message() formats a status
   * before any context is in hand, and it never touches the filesystem. */
  simplifyPath(p) {
    const rel = path.relative('.', p);
    return (rel && rel.length) ? (!p || rel.length < p.length) ? rel : p : '.';
  }
}

module.exports = PluginTool;