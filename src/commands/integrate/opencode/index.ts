/*
 * SonarQube CLI
 * Copyright (C) SonarSource Sàrl
 * mailto:info AT sonarsource DOT com
 *
 * This program is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 3 of the License, or (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public License
 * along with this program; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301, USA.
 */

// Integrate command — setup SonarQube integration for OpenCode.

import type { CommandAuthenticatedInvocationContext } from '@/core/commands/invocation-context.ts';
import {
  resolveOpenCodeConfigDir,
  resolveOpenCodeMcpFile,
} from '@/core/host/environment/agent-config-dir.ts';
import { printAgentNonInteractiveAlternativeHint } from '@/core/ui/components/agent-prompt-hint.ts';

import { finalizeAgentInstall } from '../_common/agent-integrate-postlude.ts';
import { displayAgentIntegratePrelude } from '../_common/agent-integrate-prelude.ts';
import { agentPluginManualInstructions } from '../_common/agent-plugin.ts';
import type { IntegrateAgentOptions } from '../_common/types.ts';
import { OPENCODE_INTEGRATION_ID, type OpenCodeIntegrationOptions } from './declaration.ts';
import { detectOpenCodeVersion } from './version.ts';

function legacySetupCompleteMessage(version: string): string {
  return `OpenCode ${version} detected. SonarQube setup is complete, but plugins are inactive until you upgrade to OpenCode 2.0.`;
}

export async function integrateOpenCode(
  options: IntegrateAgentOptions,
  ctx: CommandAuthenticatedInvocationContext,
): Promise<void> {
  const { auth, console } = ctx;
  if (!options.nonInteractive) {
    printAgentNonInteractiveAlternativeHint(console, 'sonar integrate opencode --non-interactive');
  }

  await displayAgentIntegratePrelude('OpenCode', auth, console);
  const version = await detectOpenCodeVersion();
  // An undetermined version is unknown, so a failed check keeps an already installed plugin.
  const pluginInstallerAvailable =
    version === undefined ? undefined : Number(version.split('.')[0]) >= 2;
  const legacyVersion = pluginInstallerAvailable === false ? version : undefined;

  await finalizeAgentInstall<OpenCodeIntegrationOptions>({
    integrationId: OPENCODE_INTEGRATION_ID,
    attrs: {
      openCodeConfigDir: resolveOpenCodeConfigDir(),
      openCodeMcpFile: resolveOpenCodeMcpFile(),
    },
    options,
    auth,
    ctx,
    featureOptions: { pluginInstallerAvailable },
  });
  if (legacyVersion) {
    console.warn(legacySetupCompleteMessage(legacyVersion));
  }
  if (!pluginInstallerAvailable) {
    console.note(
      [
        'OpenCode 2 or later was not detected. With a supported version, run:',
        ...agentPluginManualInstructions(OPENCODE_INTEGRATION_ID).slice(1),
      ],
      'Plugin setup remaining',
    );
  }
}
