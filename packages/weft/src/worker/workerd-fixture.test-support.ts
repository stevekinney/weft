import { AgentCard } from '@a2a-js/sdk';
import { createWorkflowAgentCard } from '@lostgradient/weft/a2a';
import { buildQualifiedActivityTable } from '@lostgradient/weft/worker';
import {
  defineWorker,
  implementWorkflow,
  remoteActivity,
} from '@lostgradient/weft/worker/authoring';
import { defineWorker as defineGeneratedWorker } from '@lostgradient/weft/worker/generated-authoring';
import { workflow } from '../core/types.ts';

const greeting = workflow({ name: 'greeting' })
  .activities({ greet: async (input: { name: string }) => `Hello, ${input.name}` })
  .execute(async function* (context, input: { name: string }) {
    return yield* context.run('greet', input);
  });
const activity = remoteActivity<{ name: string }, string, 'greet'>({ name: 'greet' });
const implementation = implementWorkflow(greeting, {
  activities: { greet: async (input) => `Hello, ${input.name}` },
});
const worker = defineWorker({ deployment: 'smoke', workflows: { greeting: implementation } });
const generated = defineGeneratedWorker({
  deployment: 'generated',
  workflows: { greeting: implementation },
});

export default {
  async fetch(): Promise<Response> {
    const table = buildQualifiedActivityTable(worker.workflows);
    const result = await table['greeting.greet']?.({ name: 'Worker' });
    const card = createWorkflowAgentCard({
      definition: { type: 'greeting', version: '1.0.0', tags: [] },
      inputMode: 'text',
      card: { name: 'Greeting', description: 'Greets a caller.' },
    });
    return Response.json({
      result,
      generated: generated.workflows.greeting.name,
      remote: activity.remote,
      card: AgentCard.toJSON(card),
    });
  },
};
