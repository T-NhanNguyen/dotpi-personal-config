import { testLeadRole, testLeadContext, testLeadPlanReview, testLeadExecution, testLeadOutput } from "../sections/test-lead.ts";

export default {
	name: "test-lead",
	description: "Own test design and adjudication, audit tests and evidence, run tests, and direct test-writer as needed",
	model: "openai/gpt-6.2-sol:medium",
	tools: ["read", "write", "edit", "bash", "grep", "find", "ls", "subagent", "trace_append"],
	references: ["references/test-integrity.md"],
	sections: [testLeadRole, testLeadContext, testLeadPlanReview, testLeadExecution, testLeadOutput],
} as const;
