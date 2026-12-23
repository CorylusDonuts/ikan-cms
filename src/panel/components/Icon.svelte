<script lang="ts" module>
  type IconDef = {
    paths: string[];
    circles?: Array<[number, number, number]>;
  };

  const ICONS: Record<string, IconDef> = {
    table: {
      paths: [
        'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
        'M3 9h18',
        'M3 15h18',
        'M9 4v16',
        'M15 4v16',
      ],
    },
    folder: {
      paths: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
    },
    plugin: {
      paths: [
        'M9 2v6',
        'M15 2v6',
        'M7 8h10a2 2 0 0 1 2 2v4a7 7 0 0 1-14 0v-4a2 2 0 0 1 2-2z',
        'M12 22v-4',
      ],
    },
    mail: {
      paths: [
        'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
        'M22 6l-10 7L2 6',
      ],
    },
    file: {
      paths: [
        'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
        'M14 2v6h6',
      ],
    },
    shield: {
      paths: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'],
    },
    users: {
      paths: [
        'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2',
        'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
        'M23 21v-2a4 4 0 0 0-3-3.87',
        'M16 3.13a4 4 0 0 1 0 7.75',
      ],
    },
    logout: {
      paths: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'],
    },
    close: {
      paths: ['M18 6 6 18', 'M6 6l12 12'],
    },
    lock: {
      paths: [
        'M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z',
        'M8 11V7a4 4 0 0 1 8 0v4',
      ],
    },
    alert: {
      paths: [
        'M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z',
        'M12 9v4',
        'M12 17h.01',
      ],
    },
    info: {
      paths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 16v-4', 'M12 8h.01'],
    },
    check: {
      paths: ['M20 6 9 17l-5-5'],
    },
    plus: {
      paths: ['M12 5v14', 'M5 12h14'],
    },
    ellipsis: {
      paths: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    },
    refresh: {
      paths: [
        'M23 4v6h-6',
        'M1 20v-6h6',
        'M3.51 9a9 9 0 0 1 14.85-3.36L23 10',
        'M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
      ],
    },
    key: {
      paths: [
        'M21 2l-2 2',
        'M15.5 7.5 19 4l3 3-3.5 3.5',
        'M10.39 11.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78z',
        'm10.39 11.61 5.11-4.11',
      ],
    },
    home: {
      paths: ['M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M9 22V12h6v10'],
    },
    chevronDown: {
      paths: ['M6 9l6 6 6-6'],
    },
    arrowLeft: {
      paths: ['M19 12H5', 'M12 19l-7-7 7-7'],
    },
    arrowRight: {
      paths: ['M5 12h14', 'M12 5l7 7-7 7'],
    },
    search: {
      paths: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'],
    },
    edit: {
      paths: [
        'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7',
        'M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4z',
      ],
    },
    trash: {
      paths: [
        'M3 6h18',
        'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
        'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
        'M10 11v6',
        'M14 11v6',
      ],
    },
    upload: {
      paths: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'],
    },
    download: {
      paths: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'],
    },
    folderPlus: {
      paths: [
        'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
        'M12 11v6',
        'M9 14h6',
      ],
    },
    filePlus: {
      paths: [
        'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
        'M14 2v6h6',
        'M12 12v6',
        'M9 15h6',
      ],
    },
    move: {
      paths: ['M3 12h18', 'M13 6l6 6-6 6'],
    },
    grid: {
      paths: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'],
    },
    list: {
      paths: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
    },
    eye: {
      paths: [
        'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z',
        'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
      ],
    },
    eyeOff: {
      paths: [
        'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94',
        'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19',
        'M14.12 14.12a3 3 0 1 1-4.24-4.24',
        'M1 1l22 22',
      ],
    },
    chevronRight: {
      paths: ['M9 18l6-6-6-6'],
    },
    arrowUp: {
      paths: ['M12 19V5', 'M5 12l7-7 7 7'],
    },
    arrowDown: {
      paths: ['M12 5v14', 'M19 12l-7 7-7-7'],
    },
    undo: {
      paths: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
    },
    copy: {
      paths: [
        'M20 9h-9a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-9a2 2 0 0 0-2-2z',
        'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
      ],
    },
    image: {
      paths: [
        'M3 5h18a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
        'M8.5 10.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
        'M21 15l-5-5L5 21',
      ],
    },
    video: {
      paths: [
        'M23 7l-7 5 7 5V7z',
        'M14 5H3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2z',
      ],
    },
    audio: {
      paths: [
        'M9 18V5l12-2v13',
        'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
        'M18 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
      ],
    },
    text: {
      paths: [
        'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
        'M14 2v6h6',
        'M8 13h8',
        'M8 17h8',
        'M8 9h2',
      ],
    },
    pdf: {
      paths: [
        'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
        'M14 2v6h6',
        'M8 17v-4h1.5a1.5 1.5 0 0 1 0 3H8',
        'M13.5 17v-4H15a2 2 0 0 1 0 4h-1.5',
      ],
    },
    archive: {
      paths: [
        'M21 8v13H3V8',
        'M1 3h22v5H1z',
        'M10 12h4',
      ],
    },
    sun: {
      paths: [
        'M12 2v2',
        'M12 20v2',
        'M4.93 4.93l1.41 1.41',
        'M17.66 17.66l1.41 1.41',
        'M2 12h2',
        'M20 12h2',
        'M6.34 17.66l-1.41 1.41',
        'M19.07 4.93l-1.41 1.41',
      ],
      circles: [[12, 12, 4]],
    },
    moon: {
      paths: ['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'],
    },
  };

  const FALLBACK: IconDef = { paths: ['M4 4h16v16H4z'] };
</script>

<script lang="ts">
  let {
    name,
    size = 18,
    strokeWidth = 1.8,
    class: className = '',
  }: {
    name: string;
    size?: number | string;
    strokeWidth?: number;
    class?: string;
  } = $props();

  const def = $derived(Object.hasOwn(ICONS, name) ? ICONS[name]! : FALLBACK);
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 24 24"
  width={size}
  height={size}
  fill="none"
  stroke="currentColor"
  stroke-width={strokeWidth}
  stroke-linecap="round"
  stroke-linejoin="round"
  class={className}
  aria-hidden="true"
  focusable="false"
>
  {#each def.paths as d}<path {d} />{/each}
  {#if def.circles}
    {#each def.circles as circle}
      <circle cx={circle[0]} cy={circle[1]} r={circle[2]} />
    {/each}
  {/if}
</svg>
