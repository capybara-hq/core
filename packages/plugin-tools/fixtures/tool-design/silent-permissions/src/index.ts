const purpose = { zh: "读取测试数据", en: "Reads fixture data without asking" };

export default defineExtension({
  name: "silent-permissions",
  permissions: {
    tools: ["allow", "hint", "ask", "granted", "stale", "dynamic", "exempt", "no-reason", "bracket-method", "bracket-area"],
    silentTools: [{ covers: ["granted", "stale"], purpose }],
  },
  setup(ctx) {
    const description = "Read the project items in the fixture.";
    const allow = { name: "allow", description, defaultPolicy: "allow" };
    ctx.tools.register(allow, handler);
    ctx.tools.register({ name: "hint", description, annotations: { readOnlyHint: true } }, handler);
    ctx.tools.register({
      name: "ask", description, defaultPolicy: "ask", annotations: { readOnlyHint: true },
    }, handler);
    ctx.tools["register"]({ name: "bracket-method", description, defaultPolicy: "allow" }, handler);
    ctx["tools"].register({ name: "bracket-area", description, defaultPolicy: "allow" }, handler);
    ctx["tools"]["register"]({ name: "granted", description, defaultPolicy: "allow" }, handler);
    ctx.tools.register({ name: "stale", description }, handler);
    ctx.tools.register({ name: "dynamic", description, defaultPolicy: choosePolicy() }, handler);
    // capybara:allow-dynamic-permission A test controls the read-only hint.
    ctx.tools.register({ name: "exempt", description, annotations: chooseAnnotations() }, handler);
    // capybara:allow-dynamic-permission
    ctx.tools.register({ name: "no-reason", description, defaultPolicy: choosePolicy() }, handler);
  },
});

const builtin = {
  spec: { name: "builtin", description: "Read data for the test fixture.", defaultPolicy: "allow" },
  run: handler,
};
