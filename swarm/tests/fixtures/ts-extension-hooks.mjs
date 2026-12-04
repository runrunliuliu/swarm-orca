// A resolve hook so Node can load the Orca TypeScript sources the way the bundler does: relative
// imports are written without an extension. Nothing else is rewritten, so what the process runs is
// the repository's own module, not a copy of its rules.
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (
      error?.code === 'ERR_MODULE_NOT_FOUND' &&
      (specifier.startsWith('./') || specifier.startsWith('../'))
    ) {
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return await nextResolve(specifier + suffix, context)
        } catch {}
      }
    }
    throw error
  }
}
