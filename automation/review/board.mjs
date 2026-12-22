import { boardFields } from './cases.mjs';

// The private area inherits project reader access. Only the area grants the
// managed identity work item edits. A deterministic marker repairs lost acks.
export function boards(ado) {
  return async (c, s, save) => {
    const fields = boardFields(c, s);
    const marker = 'MR-' + c.key.slice(0, 20);
    const operations = Object.entries(fields).map(([key, value]) => ({
      op: 'add',
      path: '/fields/' + key,
      value,
    }));
    const headers = { 'Content-Type': 'application/json-patch+json' };
    if (!s.board) {
      const query =
        "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.AreaPath] = 'OneHook\\Mr OneHook Feedback' AND [System.Title] CONTAINS '" +
        marker +
        "'";
      const items = (await ado('wit/wiql', 'POST', { query })).workItems;
      if (!Array.isArray(items) || items.length > 1) throw Error('Board identity conflict');
      if (items.length) s.board = items[0].id;
      else {
        // A closure can arrive before the first engineering delivery. Azure
        // requires a new issue to start in its initial state. Transition by
        // revision only after we have a verified binding.
        const create = s.adminClosure
          ? operations.filter((op) => op.path !== '/fields/System.State')
          : operations;
        const item = await ado('wit/workitems/$Issue', 'POST', create, headers);
        s.board = item.id;
        if (!s.adminClosure) s.fields = JSON.stringify(fields);
      }
      await save();
    }
    if (!s.adminClosure && s.fields === JSON.stringify(fields)) return;
    const path = 'wit/workitems/' + s.board;
    const item = await ado(path);
    if (
      item.fields['System.AreaPath'] !== fields['System.AreaPath'] ||
      !item.fields['System.Title'].includes(marker)
    )
      throw Error('Board item changed');
    await ado(path, 'PATCH', [{ op: 'test', path: '/rev', value: item.rev }, ...operations], headers);
    if (s.adminClosure) {
      const check = await ado(path);
      if (
        check.fields['System.State'] !== 'Done' ||
        check.fields['System.AreaPath'] !== fields['System.AreaPath'] ||
        !check.fields['System.Title'].includes(marker)
      )
        throw Error('Board close incomplete');
    }
    s.fields = JSON.stringify(fields);
    await save();
  };
}
