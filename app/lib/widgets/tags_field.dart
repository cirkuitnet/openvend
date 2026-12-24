import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import 'info_tip.dart';

/// The tags picked in a [TagsField], and what is being typed there.
class TagsEditor extends ChangeNotifier {
  TagsEditor(Iterable<String> tags) : _tags = [...tags];

  final List<String> _tags;
  final text = TextEditingController();
  final focus = FocusNode();

  /// Typed text counts as a tag too: people press Save without pressing Enter first.
  List<String> get value => _with(text.text);
  List<String> get picked => List.unmodifiable(_tags);
  bool has(String tag) => _tags.any((t) => t.toLowerCase() == tag.toLowerCase());

  void add(String typed) {
    final next = _with(typed);
    text.clear();
    if (next.length == _tags.length) return;
    _tags
      ..clear()
      ..addAll(next);
    notifyListeners();
  }

  void remove(String tag) {
    _tags.remove(tag);
    notifyListeners();
  }

  List<String> _with(String typed) {
    final all = [..._tags];
    final used = {for (final t in all) t.toLowerCase()};
    for (final part in typed.split(',')) {
      final tag = part.trim().replaceAll(RegExp(r'\s+'), ' ');
      if (tag.isNotEmpty && used.add(tag.toLowerCase())) all.add(tag);
    }
    return all;
  }

  @override
  void dispose() {
    text.dispose();
    focus.dispose();
    super.dispose();
  }
}

/// Pick tags or type new ones. Enter or a comma adds what was typed.
class TagsField extends ConsumerWidget {
  const TagsField(this.editor, {super.key, this.autofocus = false});
  final TagsEditor editor;
  final bool autofocus;

  /// What was typed comes first, so Enter never picks a longer tag that happens to match.
  static Iterable<String> _options(TagsEditor editor, List<String> known, String text) {
    final typed = text.trim().replaceAll(RegExp(r'\s+'), ' ');
    final lower = typed.toLowerCase();
    final matches = known.where((t) => t.toLowerCase().contains(lower) && !editor.has(t)).toList();
    if (typed.isEmpty || editor.has(typed)) return matches;
    final same = matches.where((t) => t.toLowerCase() == lower).firstOrNull;
    return [same ?? typed, ...matches.where((t) => t != same)];
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final known = [for (final t in ref.watch(tagsProvider).value ?? const <Tag>[]) t.name];
    return ListenableBuilder(
      listenable: editor,
      builder: (context, _) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 10,
        children: [
          if (editor.picked.isNotEmpty)
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final tag in editor.picked)
                  InputChip(
                    label: Text(tag),
                    deleteButtonTooltipMessage: 'Remove $tag',
                    onDeleted: () => editor.remove(tag),
                  ),
              ],
            ),
          Autocomplete<String>(
            textEditingController: editor.text,
            focusNode: editor.focus,
            optionsBuilder: (value) => _options(editor, known, value.text),
            displayStringForOption: (tag) => known.contains(tag) ? tag : 'Add "$tag"',
            onSelected: editor.add,
            fieldViewBuilder: (context, controller, focus, pickOption) => TextField(
              controller: controller,
              focusNode: focus,
              autofocus: autofocus,
              textInputAction: TextInputAction.done,
              inputFormatters: [LengthLimitingTextInputFormatter(50)],
              decoration: const InputDecoration(
                labelText: 'Tags',
                hintText: 'Type a tag, then Enter',
                suffixIcon: InfoTip(
                  'Your own labels for finding items, like a shelf or a season. Never shown to buyers.',
                ),
              ),
              onChanged: (text) {
                if (text.contains(',')) editor.add(text);
              },
              onEditingComplete: () {}, // Stay in the field for the next tag.
              onSubmitted: (_) {
                pickOption();
                editor.add(controller.text);
              },
            ),
          ),
        ],
      ),
    );
  }
}
