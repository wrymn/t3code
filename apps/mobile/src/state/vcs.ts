import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";
import { withVcsHookFailures } from "@t3tools/client-runtime/state/vcs-hook-failure";

import { connectionAtomRuntime } from "../connection/runtime";

export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime);
export const vcsActionManager = withVcsHookFailures(createVcsActionManager(connectionAtomRuntime));
