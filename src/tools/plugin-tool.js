const Tool = require('./tool.js');
const path = require('node:path');

/* Plugin tools are plain objects registered via PluginContext.tools.register()
 * so plugins never touch the Tool class (which doesn't exist inside a SEA for
 * user plugins). PluginTool bridges one onto the Tool base for the Toolbox.
 *
 * Shape: { name, description, parameters?, readonly?, ttl?, nounPlural?,
 *          nounSingular?, handler(args, ctx), permissionsFor?(args, ctx),
 *          normalizeFor?(args, ctx), replaySummaryFor?(args, ctx) } */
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
    if (typeof spec.permissionsFor === 'function') this.permissionsFor = spec.permissionsFor;
    if (typeof spec.normalizeFor === 'function') this.normalizeFor = spec.normalizeFor;
    if (typeof spec.replaySummaryFor === 'function') this.replaySummaryFor = spec.replaySummaryFor;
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