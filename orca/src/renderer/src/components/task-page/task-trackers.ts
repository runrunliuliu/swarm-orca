import type { TaskTracker } from '@/lib/task-workbench/task-list'
import type { TaskPageComposerActionsModel } from '../use-task-page-composer-actions'
import { bindTaskPageJiraItemSourceContext } from '../task-page-jira-item-source-context'
import { getTaskPageRepoSourceContext } from '../task-page-source-context'

export function taskTrackers(model: TaskPageComposerActionsModel): TaskTracker[] {
  switch (model.taskSource) {
    case 'github':
      return model.filteredWorkItems.map((item) => ({
        provider: 'github',
        context: getTaskPageRepoSourceContext(model.repoMap.get(item.repoId), 'github'),
        repoId: item.repoId,
        type: item.type,
        number: item.number,
        title: item.title,
        closed: item.state === 'closed' || item.state === 'merged',
        open: () => model.openGitHubDetailPage(item),
        create: () => model.handleUseWorkItem(item)
      }))
    case 'gitlab':
      return model.displayedGitLabItems.map((item) => ({
        provider: 'gitlab',
        context: getTaskPageRepoSourceContext(
          model.repoMap.get(item.repoId),
          'gitlab',
          item.projectRef
        ),
        repoId: item.repoId,
        type: item.type,
        number: item.number,
        title: item.title,
        closed: item.state === 'closed' || item.state === 'merged',
        open: () => model.openGitLabDetailPage(item),
        create: () => model.handleUseGitLabItem(item)
      }))
    case 'gitea':
      return model.giteaItems.map((item) => ({
        provider: 'gitea',
        context: getTaskPageRepoSourceContext(model.repoMap.get(item.repoId ?? ''), 'gitea'),
        repoId: item.repoId ?? '',
        type: 'issue',
        number: item.number,
        title: item.title,
        closed: item.state === 'closed',
        open: () => model.setGiteaDialogItem(item),
        create: () => model.handleUseGiteaItem(item)
      }))
    case 'linear':
      return model.pagedLinearIssues.map((item) => ({
        provider: 'linear',
        context: model.linearTaskSourceContext,
        identifier: item.identifier,
        workspaceId: item.workspaceId,
        url: item.url,
        title: item.title,
        closed: item.state.type === 'completed' || item.state.type === 'canceled',
        open: () => model.openLinearDetailPage(item),
        create: () => model.handleUseLinearItem(item)
      }))
    case 'jira':
      return model.sortedJiraIssues.map((item) => ({
        provider: 'jira',
        context: bindTaskPageJiraItemSourceContext({
          issue: item,
          sites: model.jiraSites,
          sourceContext: model.jiraTaskSourceContext
        }),
        identifier: item.key,
        siteId: item.siteId,
        title: item.title,
        closed: item.status.categoryKey === 'done',
        open: () => model.openJiraDetailPage(item),
        create: () => model.handleUseJiraItem(item)
      }))
  }
}
