import { $ } from '@wdio/globals';

export async function chooseCardAction(
  kind: 'comment' | 'color' | 'view' | 'delete',
): Promise<void> {
  const title = {
    color: 'normalize-space(.)="Change color"',
    comment: 'normalize-space(.)="Edit comment" or normalize-space(.)="Add comment"',
    view: 'normalize-space(.)="View annotation"',
    delete: 'normalize-space(.)="Delete annotation"',
  }[kind];
  const action = $(`//*[contains(@class,"menu-item-title") and (${title})]`);
  await action.waitForClickable({ timeout: 5000 });
  await action.click();
}
