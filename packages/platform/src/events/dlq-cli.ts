// Usage: pnpm dlq list <queue>
//        pnpm dlq replay <queue> [--id <messageId>]
// Connects with AMQP_URL (defaults to the local compose broker).
import { connectBroker } from './broker.js';
import { listDeadLetters, replayDeadLetters } from './dlq.js';

const USAGE = 'usage: pnpm dlq list <queue> | pnpm dlq replay <queue> [--id <messageId>]\n';

async function main(argv: string[]): Promise<number> {
  const [command, queue, ...rest] = argv;
  if ((command !== 'list' && command !== 'replay') || !queue) {
    process.stderr.write(USAGE);
    return 2;
  }
  const idFlag = rest.indexOf('--id');
  const messageId = idFlag >= 0 ? rest[idFlag + 1] : undefined;
  const broker = await connectBroker({
    url: process.env.AMQP_URL ?? 'amqp://ph:ph_local_only@localhost:5672',
    name: 'dlq-cli',
  });
  try {
    const result =
      command === 'list'
        ? await listDeadLetters(broker.channel, queue)
        : await replayDeadLetters(broker.channel, queue, messageId ? { messageId } : {});
    process.stdout.write(
      `${JSON.stringify({ command, queue, count: result.length, messages: result }, null, 2)}\n`,
    );
    return 0;
  } finally {
    await broker.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
