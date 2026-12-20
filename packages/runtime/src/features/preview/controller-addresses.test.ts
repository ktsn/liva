import { expect, it } from 'vite-plus/test'
import { controllerAddresses } from './controller-addresses.ts'
import { prepareLetBindingNodes } from '../../evaluation/let-bindings.ts'
import type { Target, Property } from '../../model/definition.ts'

it('resolves named controller attachments through aliases alongside inline attachments', () => {
  const controller = {
    kind: 'call',
    function: 'link',
    arguments: [{ name: 'input', value: { kind: 'number', value: 10 } }],
  } as const
  const nodes = prepareLetBindingNodes([
    { name: 'alias', initializer: { kind: 'reference', path: ['named'] } },
    { name: 'named', initializer: controller },
  ])
  const targets: Target<Property>[] = [
    {
      name: 'box',
      properties: [
        {
          name: 'translate',
          value: { kind: 'binding', expression: { kind: 'reference', path: ['alias'] } },
        },
        { name: 'width', value: { kind: 'binding', expression: controller } },
      ],
    },
  ]

  const addresses = controllerAddresses(nodes, targets)

  expect(addresses.get('alias')).toBe(JSON.stringify([JSON.stringify(['box', 'translate'])]))
  expect(addresses.get('named')).toBe(addresses.get('alias'))
})
