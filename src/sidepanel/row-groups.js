// 大きなフォルダでもスクロールバーの長さを保つ。連続するリンクだけをまとめ、
// 高さが開閉で変わる子フォルダはこれまでどおりツリーに残す。
const GROUP_SIZE = 48;
export const MAX_INLINE_ROWS = GROUP_SIZE * 2;

export function createRowGroups(tree) {
  const groups = new WeakMap();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!target.isConnected) continue;
        if (isIntersecting) mount(target);
        else if (!target.querySelector('[tabindex="0"]')) target.replaceChildren();
      }
    },
    { root: tree, rootMargin: '600px 0px' },
  );

  function mount(group) {
    if (group.firstChild) return;
    const { nodes, render } = groups.get(group);
    group.append(...nodes.map(render));
  }

  function append(folder, nodes, render) {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < nodes.length; ) {
      if (!nodes[i].url) {
        fragment.append(render(nodes[i++]));
        continue;
      }
      let end = i + 1;
      while (end < nodes.length && nodes[end].url) end++;
      if (end - i <= MAX_INLINE_ROWS) {
        while (i < end) fragment.append(render(nodes[i++]));
        continue;
      }
      while (i < end) {
        const chunk = nodes.slice(i, Math.min(i + GROUP_SIZE, end));
        const group = document.createElement('div');
        group.className = 'row-group';
        group.setAttribute('role', 'presentation');
        group.style.setProperty('--rows', String(chunk.length));
        groups.set(group, { nodes: chunk, render });
        if (i === 0) mount(group);
        observer.observe(group);
        fragment.append(group);
        i += chunk.length;
      }
    }
    folder.append(fragment);
  }

  function forget(root) {
    for (const group of root.querySelectorAll('.row-group')) observer.unobserve(group);
  }

  return { append, mount, forget };
}
