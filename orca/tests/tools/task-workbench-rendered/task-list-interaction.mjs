/**
 * Post-screenshot interaction checks for the `task_list` fixture (issue #284).
 * The main pass screenshots the unfiltered list; this then clicks the filters
 * and asserts the intersected counts, the pressed state, the empty result and
 * the search stacking, capturing a shot at each filter step so dark/light and
 * narrow/wide runs all carry before/after evidence.
 *
 * Filter lookups go through `button[aria-pressed]`: row title buttons carry
 * the same words via the state dot's accessible name, so a bare role+name
 * match is ambiguous.
 */
const filterButton = (page, text) =>
  page.locator('button[aria-pressed]').filter({ hasText: text })

const buttonText = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()

export async function checkTaskListFilters({ page, compare, failures, captureShot }) {
  // Issue #284 acceptance, checked on every theme/width variant: the main
  // working tree names itself "Main workspace" (not "main"), and no source
  // label is clipped by the grid.
  const mainRow = page.locator('[data-task-row]').filter({ hasText: 'Main workspace' })
  const mainCount = await mainRow.count()
  compare(failures, 'main-workspace-title', mainCount, 1)
  // The branch stays visible as the badge next to the renamed title, not as the
  // title itself.
  if (mainCount === 1) {
    compare(
      failures,
      'main-workspace-branch',
      /Main workspace\s+main\b/.test(await mainRow.innerText()),
      true
    )
  }
  compare(
    failures,
    'source-not-clipped',
    await page
      .locator('span.truncate.font-mono[title]')
      .evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).length),
    0
  )
  const local = filterButton(page, 'No tracker')
  await local.click()
  compare(failures, 'local-filter', await page.locator('[data-task-row]').count(), 1)
  // Inside the no-tracker scope only the one local working row remains, so the
  // status buttons must read 1, not the unfiltered totals that made the list
  // look like it lost rows.
  compare(
    failures,
    'intersected-working-count',
    await buttonText(filterButton(page, 'Working')),
    'Working 1'
  )
  compare(failures, 'local-aria-pressed', await local.getAttribute('aria-pressed'), 'true')
  await captureShot('notracker')
  await filterButton(page, 'Needs you').click()
  compare(failures, 'intersect-filters', await page.locator('[data-task-row]').count(), 0)
  compare(
    failures,
    'intersected-local-count',
    await buttonText(filterButton(page, 'No tracker')),
    'No tracker 0'
  )
  await captureShot('intersected-empty')
  await page.getByRole('button', { name: /Clear filters/ }).first().click()
  compare(failures, 'cleared-filters', await page.locator('[data-task-row]').count(), 6)
  // Search stacks on top of the chips: the counts are computed from the searched
  // rows, so a query that leaves one row must also leave one "Working" count,
  // and adding "No tracker" to it must empty the list rather than the query.
  const search = page.locator('input[type="search"]')
  await search.fill('Sparse')
  compare(failures, 'search-rows', await page.locator('[data-task-row]').count(), 1)
  compare(
    failures,
    'search-working-count',
    await buttonText(filterButton(page, 'Working')),
    'Working 1'
  )
  await local.click()
  compare(failures, 'search-intersect-empty', await page.locator('[data-task-row]').count(), 0)
  compare(
    failures,
    'search-intersect-local-count',
    await buttonText(filterButton(page, 'No tracker')),
    'No tracker 0'
  )
  await page.getByRole('button', { name: /Clear filters/ }).first().click()
  compare(failures, 'search-kept-after-clear', await page.locator('[data-task-row]').count(), 1)
  await search.fill('')
  compare(failures, 'search-cleared', await page.locator('[data-task-row]').count(), 6)
}
