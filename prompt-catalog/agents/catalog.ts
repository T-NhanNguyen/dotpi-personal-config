import { agentHandoff } from "../sections/agent-handoff.ts";
import codeAuditor from "./code-auditor.agent.ts";
import documentationReviewer from "./documentation-reviewer.agent.ts";
import explore from "./explore.agent.ts";
import testLead from "./test-lead.agent.ts";
import testWriter from "./test-writer.agent.ts";
import transcriptReview from "./transcript-review.agent.ts";
import worker from "./worker.agent.ts";

export const agentCatalog = [
	codeAuditor,
	documentationReviewer,
	explore,
	testLead,
	testWriter,
	transcriptReview,
	worker,
].map((agent) => ({ ...agent, sections: [...agent.sections, agentHandoff] }));
