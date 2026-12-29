import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { CDPSession, Page } from 'playwright-core'
import type { TabPage } from '../../src/broker/cdp.ts'
import type { Observation } from '../../src/engine/tab-router.ts'
import { EpochWatcher } from '../../src/guard/epoch-watcher.ts'
import type { AxNode } from '../../src/observation/ax-snapshot.ts'
import { RefRegistry } from '../../src/observation/ref-registry.ts'

export const tree: AxNode[] = [
  { nodeId: 'm', ignored: false, frameId: 'root', role: { type: 'role', value: 'main' } },
  {
    nodeId: 's',
    ignored: false,
    parentId: 'm',
    backendDOMNodeId: 1,
    role: { type: 'role', value: 'textbox' },
    name: { type: 'string', value: 'Search' },
  },
  {
    nodeId: 'd',
    ignored: false,
    parentId: 'm',
    role: { type: 'role', value: 'dialog' },
    name: { type: 'string', value: 'Account settings' },
  },
  {
    nodeId: 't',
    ignored: false,
    parentId: 'd',
    backendDOMNodeId: 2,
    role: { type: 'role', value: 'checkbox' },
    name: { type: 'string', value: 'Keep\nme' },
    properties: [{ name: 'checked', value: { type: 'tristate', value: 'mixed' } }],
  },
  { nodeId: 'i', ignored: true, backendDOMNodeId: 3, role: { type: 'role', value: 'link' } },
  { nodeId: 'p', ignored: false, backendDOMNodeId: 4, role: { type: 'role', value: 'paragraph' } },
]

export function fakeTab(frameUrl = 'https://example.org/'): TabPage {
  const frame = { url: () => frameUrl }
  const page = Object.assign(new EventEmitter(), {
    url: frame.url,
    mainFrame: () => frame,
    isClosed: () => false,
    evaluate: async () => ({ horizontalOverflow: 12 }),
  })
  const session = Object.assign(new EventEmitter(), {
    async send(method: string) {
      switch (method) {
        case 'Page.getLayoutMetrics':
          return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
        case 'Runtime.releaseObject':
          return {}
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'root', url: frameUrl } } }
        case 'Accessibility.getFullAXTree':
          return {
            nodes: [
              {
                nodeId: 'root',
                role: { value: 'RootWebArea' },
                frameId: 'root',
                properties: [{ name: 'url', value: { value: frameUrl } }],
              },
              ...tree,
            ],
          }
        case 'DOM.getDocument':
          return { root: { nodeId: 1 } }
        case 'DOM.querySelectorAll':
          return { nodeIds: [7] }
        case 'DOM.describeNode':
          return { node: { backendNodeId: 7, children: [{ backendNodeId: 2 }] } }
        case 'DOM.resolveNode':
          return { object: { objectId: 'o1' } }
        case 'Runtime.callFunctionOn':
          return { result: { value: {} } }
        default:
          throw new Error(`Unexpected CDP command ${method}`)
      }
    },
  })
  return { tabId: 'tab', page: page as unknown as Page, session: session as unknown as CDPSession }
}

export function fakeRequest(path = '/api') {
  return {
    method: () => 'POST',
    resourceType: () => 'fetch',
    url: () => `https://example.org${path}?secret=123#private`,
    failure: () => ({ errorText: 'net::ERR_FAILED https://example.org/?secret=123#private' }),
    headers: () => assert.fail('must not read headers'),
    postData: () => assert.fail('must not read request body'),
  }
}

export const options = { agentId: 'alice', assertOwner: () => {} }

export function engineTabs(...ids: string[]) {
  return new Map(
    ids.map(id => {
      const tab = { ...fakeTab(), tabId: id }
      const watcher = new EpochWatcher(id)
      const registry = new RefRegistry(id)
      return [id, { tab, watcher, registry } satisfies Observation]
    }),
  )
}
