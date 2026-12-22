import { RuleTester } from 'vite-plus/lint/plugins-dev'
import { describe, it } from 'vite-plus/test'
import { noCssClassInUiTests } from './no-css-class-in-ui-tests.ts'

RuleTester.describe = describe
RuleTester.it = it

const tester = new RuleTester()
const filename = 'example.ts'

tester.run('liva/no-css-class-in-ui-tests', noCssClassInUiTests, {
  valid: [
    'screen.getByRole("button", { name: "Save" })',
    'screen.getByTestId("timeline-create-surface")',
    'container.querySelector("[data-testid=surface]")',
    'container.querySelector(\'[src="./image.webp"]\')',
    'container.querySelector("div\\\\.name")',
    'container.querySelector(selector)',
    'items.find((item) => item.id === ".name")',
    'map.get(".key")',
  ].map((code) => ({ code, filename })),
  invalid: [
    'container.querySelector(".button")',
    'container.querySelectorAll("[role=dialog] > .content")',
    'element.closest(":is(.active, .selected)")',
    'element.matches("[class~=active]")',
    'page.locator(".dialog")',
    'document.getElementsByClassName("button")',
    'container["querySelector"](`.button`)',
    'container.querySelector<HTMLElement>(".button")',
  ].map((code) => ({ code, filename, errors: [{ messageId: 'classSelector' }], output: null })),
})
