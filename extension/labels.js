// Names shown to the user. Plain script (no modules) so the background page and node tests can both load it.
var CifLabels = (() => {
  // The project name from the host: one line, no control characters, at most 40 characters; '' when absent.
  const projectName = (v) => (typeof v === 'string' ? v.replace(/[\p{C}\u2028\u2029]+/gu, ' ').trim().slice(0, 40).trim() : '');
  // Tab group title: `Claude · <project>`, plain `Claude` without a project.
  const groupTitle = (project) => (project ? `Claude · ${project}` : 'Claude');
  return { projectName, groupTitle };
})();
