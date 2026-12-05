import { Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

export const NoteText = StarterKit.configure({
  heading: { levels: [2, 3] },
  link: { openOnClick: false },
});

export const NoteAttachment = Node.create({
  name: 'noteAttachment',
  group: 'block',
  atom: true,

  addAttributes() {
    return {
      id: {
        default: null,
        renderHTML: (attributes) => ({ 'data-note-attachment': attributes.id }),
      },
    };
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', HTMLAttributes];
  },
});
