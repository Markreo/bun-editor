// Phím tắt trong editor theo keymap WebStorm (Windows) — chỉ những phím cơ bản.
// Phím tắt cấp ứng dụng (Go to File, terminal, ...) nằm trong main.ts.
import { monaco } from './monaco';

const { KeyMod: M, KeyCode: K } = monaco;
const C = M.CtrlCmd;

export function installWebStormKeymap(editor: monaco.editor.IStandaloneCodeEditor) {
  // Quy tắc thêm sau thắng phím mặc định của Monaco khi trùng phím
  monaco.editor.addKeybindingRules([
    // Chọn: mở rộng / thu hẹp (tuỳ chỉnh của bạn: Ctrl+W / Ctrl+Shift+W)
    { keybinding: C | K.KeyW, command: 'editor.action.smartSelect.expand' },
    { keybinding: C | M.Shift | K.KeyW, command: 'editor.action.smartSelect.shrink' },
    // Dòng
    { keybinding: C | K.KeyD, command: 'editor.action.duplicateSelection' },
    { keybinding: C | K.KeyY, command: 'editor.action.deleteLines' },
    { keybinding: C | M.Shift | K.KeyJ, command: 'editor.action.joinLines' },
    { keybinding: C | M.Shift | K.UpArrow, command: 'editor.action.moveLinesUpAction' },
    { keybinding: C | M.Shift | K.DownArrow, command: 'editor.action.moveLinesDownAction' },
    { keybinding: M.Alt | M.Shift | K.UpArrow, command: 'editor.action.moveLinesUpAction' },
    { keybinding: M.Alt | M.Shift | K.DownArrow, command: 'editor.action.moveLinesDownAction' },
    { keybinding: M.Shift | K.Enter, command: 'editor.action.insertLineAfter' },
    { keybinding: C | M.Alt | K.Enter, command: 'editor.action.insertLineBefore' },
    // Comment
    { keybinding: C | K.Slash, command: 'editor.action.commentLine' },
    { keybinding: C | M.Shift | K.Slash, command: 'editor.action.blockComment' },
    // Đa con trỏ
    { keybinding: M.Alt | K.KeyJ, command: 'editor.action.addSelectionToNextFindMatch' },
    { keybinding: C | M.Alt | M.Shift | K.KeyJ, command: 'editor.action.selectHighlights' },
    // Tìm / thay trong file
    { keybinding: C | K.KeyR, command: 'editor.action.startFindReplaceAction' },
    { keybinding: K.F3, command: 'editor.action.nextMatchFindAction' },
    { keybinding: M.Shift | K.F3, command: 'editor.action.previousMatchFindAction' },
    // Điều hướng / thông tin code
    { keybinding: C | K.KeyB, command: 'editor.action.revealDefinition' },
    { keybinding: M.Alt | K.F7, command: 'editor.action.referenceSearch.trigger' },
    { keybinding: C | K.KeyQ, command: 'editor.action.showHover' },
    { keybinding: C | K.KeyP, command: 'editor.action.triggerParameterHints' },
    { keybinding: C | K.F12, command: 'editor.action.quickOutline' },
    { keybinding: C | M.Shift | K.KeyM, command: 'editor.action.jumpToBracket' },
    { keybinding: C | M.Alt | K.KeyB, command: 'editor.action.goToImplementation' },
    { keybinding: C | M.Shift | K.KeyB, command: 'editor.action.goToTypeDefinition' },
    { keybinding: C | M.Shift | K.KeyI, command: 'editor.action.peekDefinition' },
    // Lỗi kế tiếp / trước: F8 / Shift+F8 (mặc định Monaco) — F2 dành cho đổi tên
    // Sửa code
    { keybinding: M.Alt | K.Enter, command: 'editor.action.quickFix' },
    // Đổi tên: F2 (tuỳ chỉnh của bạn) và Shift+F6 (WebStorm)
    { keybinding: K.F2, command: 'editor.action.rename' },
    { keybinding: M.Shift | K.F6, command: 'editor.action.rename' },
    { keybinding: C | M.Alt | K.KeyO, command: 'editor.action.organizeImports' },
    { keybinding: C | M.Alt | K.KeyL, command: 'editor.action.formatDocument' },
    // Gập code
    { keybinding: C | K.Minus, command: 'editor.fold' },
    { keybinding: C | K.Equal, command: 'editor.unfold' },
    { keybinding: C | K.NumpadSubtract, command: 'editor.fold' },
    { keybinding: C | K.NumpadAdd, command: 'editor.unfold' },
    { keybinding: C | M.Shift | K.Minus, command: 'editor.foldAll' },
    { keybinding: C | M.Shift | K.Equal, command: 'editor.unfoldAll' },
    // Find Action
    { keybinding: C | M.Shift | K.KeyA, command: 'editor.action.quickCommand' },
  ]);

  // Ctrl+Shift+U: đổi hoa / thường
  editor.addAction({
    id: 'ge.toggleCase',
    label: 'Toggle Case',
    keybindings: [C | M.Shift | K.KeyU],
    run(ed) {
      const model = ed.getModel();
      const sel = ed.getSelection();
      if (!model || !sel) return;
      let text = model.getValueInRange(sel);
      if (!text) text = model.getWordAtPosition(sel.getPosition())?.word ?? '';
      const upper = text !== text.toUpperCase();
      ed.trigger('keymap', upper ? 'editor.action.transformToUppercase' : 'editor.action.transformToLowercase', null);
    },
  });
}
