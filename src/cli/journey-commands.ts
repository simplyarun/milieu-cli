import type { Command } from "commander";

/** Register only command metadata at startup. Scanner and library callers stay independent. */
export function addJourney(program: Command): void {
  const journey = program.command("journey")
    .description("Observe and verify a scoped documentation or API task")
    .configureOutput({
      // Commander emits help before it parses options. Its text is static CLI metadata.
      writeOut: text => process.stdout.write(process.argv.slice(3).includes("--json")
        ? JSON.stringify({ schemaVersion: 1, kind: "journey_help", help: text }) + "\n" : text),
      outputError: () => {}
    })
    .exitOverride();

  const command = (name: string, description: string) => journey.command(name)
    .description(description).option("--json", "Write one versioned JSON document")
    .action(async (...args: unknown[]) => {
      const cmd = args.at(-1) as Command;
      const { executeJourney } = await import("../journey/cli.js");
      await executeJourney(cmd.name(), cmd.processedArgs, cmd.opts());
    });

  command("demo", "Run both scripted working and broken cases offline");
  command("init", "Create a case template").argument("<case.json>")
    .requiredOption("--kind <kind>", "grounded_answer or api_read");
  command("validate", "Validate a case and all its targets offline").argument("<case.json>");
  command("doctor", "Check provider setup").option("--provider <provider>", "ollama or openai")
    .option("--model <id>", "Model identifier").option("--probe", "Send one synthetic model request");
  command("run", "Run one case against one approved public target").argument("<case.json>")
    .requiredOption("--target <name>", "Target in the case")
    .requiredOption("--provider <provider>", "ollama or openai")
    .requiredOption("--model <id>", "Model identifier")
    .option("--repeat <n>", "Number of fresh serial attempts, 1 through 10", "1");
  command("inspect", "Explain one saved Journey run offline").argument("<run.json>")
    .option("--verbose", "Show every assertion and the ordered event trace");
  command("compare", "Compare two completed reports offline")
    .argument("<baseline.json>").argument("<candidate.json>")
    .option("--gate", "Exit 1 for a matched direct API control regression");
}
