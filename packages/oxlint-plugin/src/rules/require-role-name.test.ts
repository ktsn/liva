import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { requireRoleName } from './require-role-name.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester()
const filename = 'example.ts'

tester.run('liva/require-role-name', requireRoleName, {
  valid: [
    'screen.getByRole("button", { name: "Jun · Soy" })',
    'page.getByRole("link", { name: /Details/ }).click()',
    'getByRole(container, "button", { name })',
    'screen.findByRole("textbox", { ["name"]: label })',
    'screen.queryByRole("slider", options)',
    'page.getByRole("button", { ...options, exact: true })',
    'screen.getByRole("button", { [key]: label })',
    'screen.getByRole(role)',
    'screen.getByRole("status")',
    'screen.findByRole("alert")',
    'screen.getAllByRole("button")',
    'queryAllByRole("link")',
    'screen.findAllByRole("menuitem")',
    'inbox.getByRole("button").count()',
    '(page.getByRole("button") as Locator).count()',
    'page.getByRole("button")!.count()',
    '(page.getByRole("button") satisfies Locator).count()',
    'expect(page.getByRole("link").filter({ visible: true })! as Locator).toHaveCount(2)',
    'page.getByRole("link").all()',
    'page.getByRole("link").elementHandles()',
    'page.getByRole("button").filter({ visible: true }).count()',
    'expect(page.getByRole("button")).toHaveCount(2)',
    'expect(page.getByRole("link")).not.toHaveCount(0)',
  ].map((code) => ({ code, filename })),
  invalid: [
    'within(row).getByRole("button")',
    'screen.queryByRole("textbox", {})',
    'screen.findByRole("slider", { value: { now: 1 } }, { timeout: 500 })',
    'page.getByRole("link").click()',
    '((page.getByRole("button")! as Locator) satisfies Locator).click()',
    'page.getByRole("button").filter({ visible: true }).click()',
    'getByRole("menuitem", { hidden: true } as const)',
    'queryByRole(container, "checkbox", { checked: true })',
    'page["getByRole"](`radio` as const).first().click()',
    'screen.findByRole("combobox", undefined, { timeout: 100 })',
  ].map((code) => ({ code, filename, errors: [{ messageId: 'missingName' }], output: null })),
})
