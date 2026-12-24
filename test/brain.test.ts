import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spokenThinking, systemPrompt } from '../src/brain/brain.ts'

test('spoken turns think as little as the model allows: adaptive on Opus, between tools elsewhere', () => {
  assert.deepEqual(spokenThinking('claude-opus-5-5'), { type: 'adaptive' })
  assert.deepEqual(spokenThinking('claude-sonnet-5-5'), { type: 'between_tools' })
})

test('Alex is told to talk as a colleague does, and what stays as strict as it was', () => {
  const rules = systemPrompt({ name: 'Alex', owner: 'Sam', ownerFull: 'Sam Lee', company: '' })
  assert.match(rules, /Talk as a good colleague does in a meeting: the answer first/)
  assert.match(rules, /Look at your earlier answers in the transcript, and don't start this one the same way/)
  assert.match(rules, /Always call Sam by name, never by a pronoun/)
  assert.match(rules, /Only the wording is relaxed: keep every condition, and say so when something isn't certain or decided/)
  assert.match(rules, /If someone asks, you are an AI/)
})
