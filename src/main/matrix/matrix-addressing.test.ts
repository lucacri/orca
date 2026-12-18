import { describe, expect, it } from 'vitest'
import {
  isMatrixUserId,
  matrixExternalId,
  mentionsMatrixUser,
  parseMatrixExternalId,
  stripMatrixMention,
  stripReplyFallback
} from './matrix-addressing'

describe('matrix addressing', () => {
  it('round-trips a conversation id whose room id has colons', () => {
    const roomId = '!AbC:matrix.example.org:8448'
    const id = matrixExternalId('a1b2c3d4e5f6', roomId)
    expect(id.split(':')[0]).toBe('a1b2c3d4e5f6')
    expect(parseMatrixExternalId(id)).toEqual({ accountId: 'a1b2c3d4e5f6', roomId })
    expect(parseMatrixExternalId('!room:example.org')).toBeNull()
    expect(parseMatrixExternalId('a1b2c3d4e5f6:#alias:example.org')).toBeNull()
  })

  it('accepts only full Matrix user ids', () => {
    expect(isMatrixUserId('@luca:home.example.org')).toBe(true)
    expect(isMatrixUserId('@luca:example.org:8448')).toBe(true)
    for (const bad of ['luca', '@luca', '@luca:', '@lu ca:example.org', '@a:b:c:d']) {
      expect(isMatrixUserId(bad)).toBe(false)
    }
  })

  it('strips only a leading quote block', () => {
    expect(stripReplyFallback('> <@a:b.c> first\n> second\n\nmy reply\n> kept')).toBe(
      'my reply\n> kept'
    )
    expect(stripReplyFallback('> quoted\r\n\r\nreply')).toBe('reply')
    expect(stripReplyFallback('plain > text')).toBe('plain > text')
  })

  it('finds and removes a mention of the bot', () => {
    const bot = '@homeybot:example.org'
    expect(mentionsMatrixUser({ body: 'hi', 'm.mentions': { user_ids: [bot] } }, bot)).toBe(true)
    expect(mentionsMatrixUser({ body: `${bot} hi` }, bot)).toBe(true)
    expect(mentionsMatrixUser({ body: 'hi homeybot' }, bot)).toBe(false)
    expect(stripMatrixMention('HomeyBot: lights off', bot, 'HomeyBot')).toBe('lights off')
    expect(stripMatrixMention(`${bot} lights off`, bot)).toBe('lights off')
    expect(stripMatrixMention('homeybots are fun', bot)).toBe('homeybots are fun')
  })
})
