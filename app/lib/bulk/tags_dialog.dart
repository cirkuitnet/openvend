import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import '../widgets/tags_field.dart';
import 'selection.dart';

Future<void> showBulkTags(BuildContext context) => attempt(context, () async {
  final container = ProviderScope.containerOf(context);
  final selection = container.read(selectionProvider)?.toRequest();
  if (selection == null) return;
  final summary = await container
      .read(apiProvider)
      .bulk
      .summarizeItems(body: SummarizeItemsRequest(selection: selection));
  if (!context.mounted) return;
  final changed = await showDialog<int>(
    context: context,
    builder: (_) => _BulkTagsDialog(selection: selection, summary: summary),
  );
  if (changed == null) return;
  container.read(selectionProvider.notifier).clear();
  refreshInventory(container.invalidate);
  if (context.mounted) showMessage(context, 'Changed the tags of ${plural(changed, 'item')}.');
});

/// The tags all of the items have, to edit like those of one item, and below them the ones only some have.
class _BulkTagsDialog extends ConsumerStatefulWidget {
  const _BulkTagsDialog({required this.selection, required this.summary});
  final ItemSelection selection;
  final SelectionSummary summary;

  @override
  ConsumerState<_BulkTagsDialog> createState() => _BulkTagsDialogState();
}

class _BulkTagsDialogState extends ConsumerState<_BulkTagsDialog> {
  late final _onAll = [
    for (final t in widget.summary.tags)
      if (t.items == widget.summary.items) t.name,
  ];
  late final _onSome = [
    for (final t in widget.summary.tags)
      if (t.items < widget.summary.items) t,
  ];
  late final _tags = TagsEditor(_onAll);
  final _removed = <String>{};

  @override
  void dispose() {
    _tags.dispose();
    super.dispose();
  }

  Future<int?> _save() async {
    bool among(String tag, Iterable<String> tags) => tags.any((t) => t.toLowerCase() == tag.toLowerCase());
    final wanted = _tags.value;
    final add = [
      for (final t in wanted)
        if (!among(t, _onAll)) t,
    ];
    final remove = [
      for (final t in [..._onAll, ..._removed])
        if (!among(t, wanted)) t,
    ];
    if (add.isEmpty && remove.isEmpty) return null;
    final done = await ref
        .read(apiProvider)
        .bulk
        .tagItems(
          body: TagItemsRequest(selection: widget.selection, add: add, remove: remove),
        );
    return done.items;
  }

  @override
  Widget build(BuildContext context) => FormDialog<int?>(
    title: 'Tags for ${plural(widget.summary.items, 'item')}',
    submitLabel: 'Save',
    onSubmit: _save,
    children: [
      ListenableBuilder(
        listenable: _tags,
        builder: (context, _) {
          final some = [
            for (final t in _onSome)
              if (!_tags.has(t.name) && !_removed.contains(t.name)) t,
          ];
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 8,
            children: [
              TagsField(_tags),
              if (some.isNotEmpty) ...[
                const SizedBox.shrink(),
                Text('Only on some', style: context.text.labelLarge),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final t in some)
                      InputChip(
                        label: Text('${t.name} · ${count(t.items)}'),
                        tooltip: 'Add to all',
                        onPressed: () => _tags.add(t.name),
                        deleteButtonTooltipMessage: 'Remove ${t.name}',
                        onDeleted: () => setState(() => _removed.add(t.name)),
                      ),
                  ],
                ),
              ],
            ],
          );
        },
      ),
    ],
  );
}
