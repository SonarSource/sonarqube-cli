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

import type {
  CliState,
  InstalledIntegrationDependency,
  InstalledIntegrationFeature,
  InstalledSubfeature,
} from '@/core/state/state.ts';
import type { Console } from '@/core/ui/console.ts';

import type { DependencyDeclaration } from '../dependencies';
import type { ResourceDeclaration } from '../resources';
import {
  findInstalledFeature,
  recordedFeatureOperations,
  recordedFeatureResources,
  recordInstalledFeature,
  removeInstalledFeature,
} from './installation-recorder.ts';
import type {
  AppliedFeature,
  AppliedOperation,
  AppliedResource,
  ContainerIntegrationContext,
  FeatureApplication,
  FeatureDeclaration,
  FeatureOperation,
  FeatureSkipped,
  InstalledDependency,
  IntegrationContext,
  IntegrationDeclaration,
  IntegrationExecutionMode,
  SubfeatureDeclaration,
} from './types.ts';
import { isFeatureContainer } from './types.ts';

function resolveVersion(version: string | undefined): string {
  return version ?? '0';
}

function declaredSubfeatures<TOptions>(
  feature: FeatureDeclaration<TOptions>,
): SubfeatureDeclaration<TOptions>[] {
  return isFeatureContainer(feature) ? feature.subfeatures : [];
}

function activeSubfeatures<TOptions>(
  application: FeatureApplication<TOptions>,
): SubfeatureDeclaration<TOptions>[] {
  return application.subfeatureApplications
    .filter((subfeatureApplication) => subfeatureApplication.active)
    .map((subfeatureApplication) => subfeatureApplication.subfeature);
}

function resolveAllDeps<TOptions>(
  feature: FeatureDeclaration<TOptions>,
  subfeatures: SubfeatureDeclaration<TOptions>[],
): DependencyDeclaration[] {
  return [...(feature.dependencies ?? []), ...subfeatures.flatMap((s) => s.dependencies ?? [])];
}

function resolveAllResources<TOptions>(
  feature: FeatureDeclaration<TOptions>,
  subfeatures: SubfeatureDeclaration<TOptions>[],
): ResourceDeclaration[] {
  return [...(feature.resources ?? []), ...subfeatures.flatMap((s) => s.resources ?? [])];
}

function resolveAllOperations<TOptions>(
  feature: FeatureDeclaration<TOptions>,
  subfeatures: SubfeatureDeclaration<TOptions>[],
): FeatureOperation[] {
  return [...(feature.operations ?? []), ...subfeatures.flatMap((s) => s.operations ?? [])];
}
interface ApplyFeatureCallbacks<TOptions = Record<string, unknown>> {
  onFeatureApplyStart?: (application: FeatureApplication<TOptions>) => void;
  onDependencyInstalled?: (dependency: DependencyDeclaration) => void;
  onDependencySkipped?: (dependency: DependencyDeclaration) => void;
  onResourceInstalled?: (resource: ResourceDeclaration) => void;
  onResourceSkipped?: (resource: ResourceDeclaration) => void;
  onOperationApplied?: (operation: FeatureOperation) => void;
}

interface ApplyAndRecordFeaturesOptions<TOptions = Record<string, unknown>> {
  console: Console;
  callbacks?: ApplyFeatureCallbacks<TOptions>;
  continueOnFeatureError?: boolean;
  executionMode?: IntegrationExecutionMode;
  onFeatureSkipped?: (application: FeatureApplication<TOptions>, result: FeatureSkipped) => void;
  onFeatureError?: (application: FeatureApplication<TOptions>, error: Error) => void;
}

interface PreparedFeatureExecution<TOptions = Record<string, unknown>> {
  application: FeatureApplication<TOptions>;
  context: IntegrationContext;
  installedFeature: InstalledIntegrationFeature | undefined;
}

interface PreparedDependencies {
  resolvedDependencies: Map<string, InstalledDependency>;
  installedDependencies: Map<string, InstalledDependency>;
  failedDependencies: Map<string, Error>;
}

interface UniqueDependencyExecution<TOptions = Record<string, unknown>> {
  dependency: DependencyDeclaration;
  execution: PreparedFeatureExecution<TOptions>;
}

export interface RemoveFeatureCallbacks<TOptions = Record<string, unknown>> {
  onFeatureRemoveStart?: (feature: FeatureDeclaration<TOptions>) => void;
  onResourceRemoved?: (resource: ResourceDeclaration) => void;
  onResourceSkipped?: (resource: ResourceDeclaration) => void;
  onOperationUndone?: (operation: FeatureOperation) => void;
}

export class IntegrationInstaller {
  findInstalledDependency(
    state: CliState,
    dependency: DependencyDeclaration,
  ): InstalledIntegrationDependency | undefined {
    return state.dependencies.installed.find((entry) => entry.id === dependency.id);
  }

  async dependencyNeedsInstall(
    context: IntegrationContext,
    dependency: DependencyDeclaration,
  ): Promise<boolean> {
    const installedDependency = this.findInstalledDependency(context.state, dependency);
    if (!installedDependency) {
      return true;
    }
    if (resolveVersion(installedDependency.version) !== resolveVersion(dependency.version)) {
      return true;
    }
    return !(await dependency.isInstalled(context));
  }

  async resourceNeedsApply(
    context: IntegrationContext,
    installedFeature: InstalledIntegrationFeature | undefined,
    resource: ResourceDeclaration,
  ): Promise<boolean> {
    const installedResource = installedFeature
      ? recordedFeatureResources(installedFeature).find((entry) => entry.id === resource.id)
      : undefined;
    if (!installedResource) {
      return true;
    }
    if (resolveVersion(installedResource.version) !== resolveVersion(resource.version)) {
      return true;
    }
    return !(await resource.isApplied(context));
  }

  operationNeedsApply(
    installedFeature: InstalledIntegrationFeature | undefined,
    operation: FeatureOperation,
  ): boolean {
    const installedOperation = installedFeature
      ? recordedFeatureOperations(installedFeature).find((entry) => entry.id === operation.id)
      : undefined;
    return (
      !installedOperation ||
      resolveVersion(installedOperation.version) !== resolveVersion(operation.version)
    );
  }

  async applyAndRecordFeatures<TOptions>(
    state: CliState,
    integration: IntegrationDeclaration<TOptions>,
    applications: FeatureApplication<TOptions>[],
    options: ApplyAndRecordFeaturesOptions<TOptions>,
  ): Promise<InstalledIntegrationFeature[]> {
    const executions = this.prepareFeatureExecutions(
      state,
      integration,
      applications,
      options.executionMode ?? 'install',
      options.console,
    );
    if (executions.length === 0) {
      return [];
    }

    const preparedDependencies = await this.prepareUniqueDependencies(
      executions,
      options.callbacks ?? {},
    );
    const installedFeatures: InstalledIntegrationFeature[] = [];

    for (const execution of executions) {
      try {
        options.callbacks?.onFeatureApplyStart?.(execution.application);
        await this.removeDeactivatedSubfeatures(execution);
        const applied = await this.applyFeatureWithUniqueDependencies(
          execution,
          preparedDependencies,
          options.callbacks ?? {},
        );
        if ('reason' in applied) {
          options.onFeatureSkipped?.(execution.application, applied);
          continue;
        }
        installedFeatures.push(
          recordInstalledFeature(
            state,
            execution.context,
            integration,
            execution.application.feature,
            activeSubfeatures(execution.application),
            applied,
          ),
        );
      } catch (error) {
        if (options.continueOnFeatureError !== true) {
          throw error;
        }
        options.onFeatureError?.(execution.application, error as Error);
      }
    }

    return installedFeatures;
  }

  async removeFeature<TOptions>(
    context: IntegrationContext,
    feature: FeatureDeclaration<TOptions>,
    callbacks: RemoveFeatureCallbacks<TOptions> = {},
    installedFeature?: InstalledIntegrationFeature,
  ): Promise<void> {
    const removalContext: IntegrationContext = installedFeature
      ? {
          ...context,
          executionMode: 'update',
          attrs: installedFeature.attrs ?? context.attrs,
          recordedResources: recordedFeatureResources(installedFeature),
        }
      : context;
    const subfeatures = declaredSubfeatures(feature);
    for (const resource of resolveAllResources(feature, subfeatures)) {
      const recorded = installedFeature
        ? recordedFeatureResources(installedFeature).find((entry) => entry.id === resource.id)
        : undefined;
      await resource.remove({ ...removalContext, resourcePath: recorded?.path }); // NOSONAR: resources can patch the same file and must be removed in order.
      callbacks.onResourceRemoved?.(resource);
    }

    for (const cleanup of feature.legacyCleanups ?? []) {
      await cleanup.remove(removalContext); // NOSONAR: cleanups can patch the same file and must be removed in order.
    }

    for (const operation of [...resolveAllOperations(feature, subfeatures)].reverse()) {
      if (operation.undo) {
        await operation.undo(removalContext); // NOSONAR: undo operations must preserve reverse installation order.
        callbacks.onOperationUndone?.(operation);
      }
    }
  }

  /**
   * Remove the given features and update state: tear down each feature's
   * resources/operations and prune the recorded state entries.
   * Returns the removed feature declarations.
   */
  async removeAndRecordFeatures<TOptions>(
    state: CliState,
    integration: IntegrationDeclaration<TOptions>,
    applications: FeatureApplication<TOptions>[],
    options: { console: Console; callbacks?: RemoveFeatureCallbacks<TOptions> },
  ): Promise<FeatureDeclaration<TOptions>[]> {
    const removed: FeatureDeclaration<TOptions>[] = [];

    for (const application of applications) {
      const feature = application.feature;
      const context = this.contextForApplication(state, application, 'install', options.console);

      options.callbacks?.onFeatureRemoveStart?.(feature);
      if (application.removeExternal) {
        await application.removeExternal(); // NOSONAR: feature removals and state updates must remain ordered.
      } else {
        const installedFeature = findInstalledFeature(state, context, integration, feature);
        const callbacks = options.callbacks ?? {};
        await this.removeFeature(context, feature, callbacks, installedFeature); // NOSONAR: feature removals and state updates must remain ordered.
      }

      removeInstalledFeature(state, context, integration, feature);

      removed.push(feature);
    }

    return removed;
  }

  /**
   * Tear down the assets of subfeatures that are recorded as installed but are
   * no longer active, before recording replaces their state entry.
   */
  private async removeDeactivatedSubfeatures<TOptions>(
    execution: PreparedFeatureExecution<TOptions>,
  ): Promise<void> {
    const existingSubfeatures = execution.installedFeature?.subfeatures ?? [];
    if (existingSubfeatures.length === 0) {
      return;
    }

    const activeSubfeatureIds = new Set(
      activeSubfeatures(execution.application).map((subfeature) => subfeature.id),
    );
    const declared = declaredSubfeatures(execution.application.feature);

    for (const recorded of existingSubfeatures) {
      if (activeSubfeatureIds.has(recorded.featureId)) {
        continue;
      }
      await this.removeKnownSubfeatureAssets(execution.context, declared, recorded);
    }
  }

  /**
   * Subfeatures removed entirely from the declaration cannot be resolved here.
   * Their assets must instead be removed by the container's legacyCleanups property.
   */
  private async removeKnownSubfeatureAssets<TOptions>(
    context: IntegrationContext,
    declaredSubfeatures: SubfeatureDeclaration<TOptions>[],
    recorded: InstalledSubfeature,
  ): Promise<void> {
    const subfeature = declaredSubfeatures.find((entry) => entry.id === recorded.featureId);
    if (!subfeature) {
      return;
    }

    const recordedResourceIds = new Set((recorded.resources ?? []).map((entry) => entry.id));
    const recordedOperationIds = new Set((recorded.operations ?? []).map((entry) => entry.id));

    for (const resource of subfeature.resources ?? []) {
      if (recordedResourceIds.has(resource.id)) {
        const removalContext = {
          ...context,
          resourcePath: recorded.resources?.find((entry) => entry.id === resource.id)?.path,
        };
        await resource.remove(removalContext); // NOSONAR: resources can patch the same file and must be removed in order.
      }
    }

    for (const operation of [...(subfeature.operations ?? [])].reverse()) {
      if (recordedOperationIds.has(operation.id)) {
        await operation.undo?.(context);
      }
    }
  }

  private async prepareUniqueDependencies<TOptions>(
    executions: PreparedFeatureExecution<TOptions>[],
    callbacks: ApplyFeatureCallbacks<TOptions> = {},
  ): Promise<PreparedDependencies> {
    const resolvedDependencies = new Map<string, InstalledDependency>();
    const installedDependencies = new Map<string, InstalledDependency>();
    const failedDependencies = new Map<string, Error>();

    for (const execution of this.collectUniqueDependencies(executions)) {
      const existingDependency = this.findInstalledDependency(
        execution.execution.context.state,
        execution.dependency,
      );
      const dependencyContext = {
        ...execution.execution.context,
        resolvedDependencies: this.makeResolvedDependencies(
          execution.execution.context.state,
          execution.execution.application,
          resolvedDependencies,
        ),
      };

      if (!(await this.dependencyNeedsInstall(dependencyContext, execution.dependency))) {
        if (existingDependency) {
          resolvedDependencies.set(execution.dependency.id, existingDependency);
        }
        callbacks.onDependencySkipped?.(execution.dependency);
        continue;
      }

      try {
        const installedDependency = await execution.dependency.installOrUpdate({
          ...dependencyContext,
          existingDependency,
        });
        resolvedDependencies.set(installedDependency.id, installedDependency);
        installedDependencies.set(installedDependency.id, installedDependency);
        callbacks.onDependencyInstalled?.(execution.dependency);
      } catch (error) {
        failedDependencies.set(execution.dependency.id, error as Error);
      }
    }

    return { resolvedDependencies, installedDependencies, failedDependencies };
  }

  private async applyFeatureWithUniqueDependencies<TOptions>(
    execution: PreparedFeatureExecution<TOptions>,
    preparedDependencies: PreparedDependencies,
    callbacks: ApplyFeatureCallbacks<TOptions> = {},
  ): Promise<AppliedFeature | FeatureSkipped> {
    const { application, context, installedFeature } = execution;
    const { feature } = application;
    const subfeatures = activeSubfeatures(application);
    const dependencyIds = new Set<string>();
    const dependencies: InstalledDependency[] = [];
    const resources: AppliedResource[] = [];
    const operations: AppliedOperation[] = [];

    for (const dependency of resolveAllDeps(feature, subfeatures)) {
      const dependencyError = preparedDependencies.failedDependencies.get(dependency.id);
      if (dependencyError) {
        throw dependencyError;
      }

      const installedDependency = preparedDependencies.installedDependencies.get(dependency.id);
      if (installedDependency && !dependencyIds.has(dependency.id)) {
        dependencies.push(installedDependency);
        dependencyIds.add(dependency.id);
      }
    }

    const resolvedDependencies = this.makeResolvedDependencies(
      context.state,
      application,
      preparedDependencies.resolvedDependencies,
    );
    const featureContext = this.buildFeatureContext(context, application, resolvedDependencies);

    await this.cleanupRecordedLegacyInstallations(feature, featureContext);

    for (const resource of resolveAllResources(feature, subfeatures)) {
      if (!(await this.resourceNeedsApply(featureContext, installedFeature, resource))) {
        callbacks.onResourceSkipped?.(resource);
        continue;
      }
      resources.push(await resource.apply(featureContext));
      callbacks.onResourceInstalled?.(resource);
    }

    for (const operation of resolveAllOperations(feature, subfeatures)) {
      if (operation.shouldApply && !(await operation.shouldApply(featureContext))) {
        continue;
      }
      const outcome = await operation.apply(featureContext);
      if (outcome) return outcome;
      operations.push({ id: operation.id, version: operation.version });
      callbacks.onOperationApplied?.(operation);
    }

    return { dependencies, resources, operations };
  }

  private buildFeatureContext<TOptions>(
    context: IntegrationContext,
    application: FeatureApplication<TOptions>,
    resolvedDependencies: ReadonlyMap<string, InstalledDependency>,
  ): IntegrationContext {
    if (!isFeatureContainer(application.feature)) {
      return { ...context, resolvedDependencies };
    }
    return {
      ...context,
      resolvedDependencies,
      activeSubfeatures: activeSubfeatures(application),
    } as ContainerIntegrationContext;
  }

  private async cleanupRecordedLegacyInstallations<TOptions>(
    feature: FeatureDeclaration<TOptions>,
    featureContext: IntegrationContext,
  ) {
    for (const cleanup of feature.legacyCleanups ?? []) {
      await cleanup.remove(featureContext);
    }
  }

  private prepareFeatureExecutions<TOptions>(
    state: CliState,
    integration: IntegrationDeclaration<TOptions>,
    applications: FeatureApplication<TOptions>[],
    executionMode: IntegrationExecutionMode,
    console: Console,
  ): PreparedFeatureExecution<TOptions>[] {
    return applications.map((application) => {
      const context = this.contextForApplication(state, application, executionMode, console);
      const installedFeature = findInstalledFeature(
        state,
        context,
        integration,
        application.feature,
      );
      context.recordedResources = installedFeature
        ? recordedFeatureResources(installedFeature)
        : application.recordedResources;
      return { application, context, installedFeature };
    });
  }

  private contextForApplication<TOptions>(
    state: CliState,
    application: FeatureApplication<TOptions>,
    executionMode: IntegrationExecutionMode,
    console: Console,
  ): IntegrationContext {
    return {
      state,
      targetRoot: application.targetRoot,
      scope: application.scope,
      executionMode,
      console,
      auth: application.auth,
      force: application.force,
      attrs: application.attrs,
      resolvedDependencies: new Map(),
    };
  }

  private collectUniqueDependencies<TOptions>(
    executions: PreparedFeatureExecution<TOptions>[],
  ): UniqueDependencyExecution<TOptions>[] {
    const dependencies = new Map<string, UniqueDependencyExecution<TOptions>>();

    for (const execution of executions) {
      for (const dependency of resolveAllDeps(
        execution.application.feature,
        activeSubfeatures(execution.application),
      )) {
        const existing = dependencies.get(dependency.id);
        if (existing && existing.dependency !== dependency) {
          throw new Error(
            `Dependency ${dependency.id} is declared by multiple instances. Reuse the same dependency declaration when sharing a dependency across features.`,
          );
        }
        if (!existing) {
          dependencies.set(dependency.id, { dependency, execution });
        }
      }
    }

    return [...dependencies.values()];
  }

  private makeResolvedDependencies<TOptions>(
    state: CliState,
    application: FeatureApplication<TOptions>,
    overrides: ReadonlyMap<string, InstalledDependency> = new Map(),
  ): Map<string, InstalledDependency> {
    const resolvedDependencies = new Map<string, InstalledDependency>();
    for (const dependency of resolveAllDeps(application.feature, activeSubfeatures(application))) {
      const installedDependency =
        overrides.get(dependency.id) ?? this.findInstalledDependency(state, dependency);
      if (installedDependency) {
        resolvedDependencies.set(dependency.id, installedDependency);
      }
    }
    return resolvedDependencies;
  }
}

export const integrationInstaller = new IntegrationInstaller();
