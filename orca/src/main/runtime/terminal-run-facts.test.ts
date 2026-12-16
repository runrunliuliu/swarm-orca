import { describe, expect, it } from 'vitest'
import { TerminalRunFactsRegister } from './terminal-run-facts'

describe('terminal run facts', () => {
  it('fences every driving/launch write, including same-millisecond writes', () => {
    const facts = new TerminalRunFactsRegister()
    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1' })
    facts.recordInput('pty-1', 'launch', 'traex\r', 100)
    facts.recordInput('pty-1', 'driving', '/menu', 100)
    expect(facts.readInputFence('pty-1', 'inc-1')).toMatchObject({
      sequence: 2,
      lastInputAt: 100,
      complete: true
    })
    expect(facts.readInputFence('pty-1', 'inc-2')).toBeNull()
    facts.delete('pty-1')
    expect(facts.readInputFence('pty-1', 'inc-1')).toBeNull()
  })
  it('reads a run main never saw committed as not fresh', () => {
    expect(new TerminalRunFactsRegister().read('pty-1', 'inc-1')).toEqual({
      freshSpawn: false,
      firstUserInputAt: null
    })
  })

  it('keeps the first user input across later input and a re-registration of the same process', () => {
    const facts = new TerminalRunFactsRegister()
    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1' })
    facts.recordInput('pty-1', 'driving', 'ls\r', 100)
    facts.recordInput('pty-1', 'driving', 'ls\r', 200)

    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1', isReattach: true })

    expect(facts.read('pty-1', 'inc-1')).toEqual({ freshSpawn: true, firstUserInputAt: 100 })
  })

  it('starts a new process clean', () => {
    const facts = new TerminalRunFactsRegister()
    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1' })
    facts.recordInput('pty-1', 'driving', 'ls\r', 100)

    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-2' }, { tabId: 'source-tab' })

    expect(facts.read('pty-1', 'inc-2')).toEqual({ freshSpawn: true, firstUserInputAt: null })
    expect(facts.read('pty-1', 'inc-1')).toEqual({ freshSpawn: false, firstUserInputAt: null })
  })

  it('plants an adopted run once and never disturbs an existing record', () => {
    const facts = new TerminalRunFactsRegister()

    facts.ensureRunFacts('pty-1', 'inc-1')
    facts.recordInput('pty-1', 'driving', 'ls\r', 100)
    facts.ensureRunFacts('pty-1', 'inc-2')

    expect(facts.readLastDrivingInputAt('pty-1')).toBe(100)
    expect(facts.read('pty-1', 'inc-1')).toEqual({ freshSpawn: false, firstUserInputAt: 100 })
    expect(facts.readInputFence('pty-1', 'inc-1')?.complete).toBe(false)
  })

  it('lets a real spawn commit replace an adoption-planted record for the same incarnation', () => {
    const facts = new TerminalRunFactsRegister()

    facts.ensureRunFacts('pty-1', 'inc-1')
    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1' })

    expect(facts.read('pty-1', 'inc-1')).toEqual({ freshSpawn: true, firstUserInputAt: null })
    expect(facts.readInputFence('pty-1', 'inc-1')?.complete).toBe(true)
  })

  it('never reads a reattached process as fresh', () => {
    const facts = new TerminalRunFactsRegister()

    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1', isReattach: true })

    expect(facts.read('pty-1', 'inc-1').freshSpawn).toBe(false)
    expect(facts.readInputFence('pty-1', 'inc-1')?.complete).toBe(false)
  })

  it('starts clean when a commit carries no incarnation to tell it from a new process', () => {
    const facts = new TerminalRunFactsRegister()
    facts.recordSpawnCommit({ id: 'pty-1' })
    facts.recordInput('pty-1', 'driving', 'ls\r', 100)

    facts.recordSpawnCommit({ id: 'pty-1', isReattach: true })

    expect(facts.read('pty-1', null)).toEqual({ freshSpawn: false, firstUserInputAt: null })
  })

  it.each([
    ['a launch write', 'launch', 'echo startup\r'],
    ['a query reply', 'query-reply', '\x1b[1;1R'],
    ['driving bytes that are only a terminal reply', 'driving', '\x1b[1;1R'],
    ['driving bytes that are only focus reports', 'driving', '\x1b[I\x1b[O']
  ] as const)('records nothing for %s', (_label, inputKind, data) => {
    const facts = new TerminalRunFactsRegister()
    facts.recordSpawnCommit({ id: 'pty-1', incarnationId: 'inc-1' })

    facts.recordInput('pty-1', inputKind, data, 100)

    expect(facts.read('pty-1', 'inc-1').firstUserInputAt).toBeNull()
    expect(facts.readInputFence('pty-1', 'inc-1')?.sequence).toBe(inputKind === 'launch' ? 1 : 0)
  })
})
