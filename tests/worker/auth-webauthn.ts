import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { Buffer } from 'node:buffer'

// A UV-capable software authenticator. Fixed-size CBOR for ES256 and "none" attestation.
export function authenticator(origin: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const credential = crypto.getRandomValues(new Uint8Array(32))
  const id = Buffer.from(credential).toString('base64url')
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest()
  const rp = hash(Buffer.from(new URL(origin).hostname))
  const hex = (s: string) => Buffer.from(s, 'hex')
  const point = publicKey.export({ format: 'jwk' })
  const cose = Buffer.concat([
    hex('a5010203262001215820'),
    Buffer.from(point.x ?? '', 'base64url'),
    hex('225820'),
    Buffer.from(point.y ?? '', 'base64url'),
  ])
  const data = (challenge: string, type: string) =>
    Buffer.from(JSON.stringify({ type, origin, challenge, crossOrigin: false }))
  const common = { type: 'public-key', id, rawId: id, clientExtensionResults: {} }
  return {
    registration(challenge: string) {
      const auth = Buffer.concat([
        rp,
        hex('4500000000'),
        Buffer.alloc(16),
        hex('0020'),
        credential,
        cose,
      ])
      const attestation = Buffer.concat([
        hex('a363666d74646e6f6e656761747453746d74a068617574684461746158'),
        Buffer.from([auth.length]),
        auth,
      ])
      return {
        ...common,
        response: {
          transports: ['internal'],
          clientDataJSON: data(challenge, 'webauthn.create').toString('base64url'),
          attestationObject: attestation.toString('base64url'),
        },
      }
    },
    assertion(challenge: string) {
      const client = data(challenge, 'webauthn.get')
      const auth = Buffer.concat([rp, hex('0500000001')])
      const signature = sign('sha256', Buffer.concat([auth, hash(client)]), privateKey)
      return {
        ...common,
        response: {
          clientDataJSON: client.toString('base64url'),
          authenticatorData: auth.toString('base64url'),
          signature: signature.toString('base64url'),
        },
      }
    },
  }
}
