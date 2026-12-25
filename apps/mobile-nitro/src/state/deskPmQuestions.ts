import {
  createDeskPmThreadAtom,
  createPhoneDeskPmQuestionsAtom,
} from "../features/thread/deskPmQuestions.logic.ts";
import { environmentPresentations, environmentShell } from "./environments.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreads, environmentThreadShells } from "./threads.ts";

export const deskPmQuestionsAtom = createPhoneDeskPmQuestionsAtom(
  {
    serverConfigAtom: serverEnvironment.configValueAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  },
  environmentThreads,
);

export const deskPmThreadAtom = createDeskPmThreadAtom(serverEnvironment.configValueAtom);
