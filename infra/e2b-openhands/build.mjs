const apiKey = process.env.E2B_API_KEY?.trim();

if (!apiKey) {
  console.error(
    "Missing E2B_API_KEY. Set it in the operator environment before building the experimental template.",
  );
  process.exitCode = 1;
} else {
  try {
    const [{ Template }, { TEMPLATE_ALIAS, template }] = await Promise.all([
      import("e2b"),
      import("./template.mjs"),
    ]);
    const result = await Template.build(template, TEMPLATE_ALIAS, {
      apiKey,
      cpuCount: 2,
      memoryMB: 4096,
    });

    console.info(`E2B experimental template ready: ${TEMPLATE_ALIAS}`);
    console.info(`Template ID: ${result.templateId}`);
    console.info(
      "Configure this ID as MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE on the Python sidecar only.",
    );
    console.info(
      "Do NOT configure it as MAVLY_RUNTIME_SANDBOX_TEMPLATE; the production runtime template is separate.",
    );
  } catch {
    console.error(
      "E2B template build failed. Review the build in the E2B dashboard; no credentials or provider error details were printed.",
    );
    process.exitCode = 1;
  }
}
