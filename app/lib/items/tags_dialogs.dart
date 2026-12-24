import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import '../widgets/tags_field.dart';

/// The tags of one item. Pops with true once they are saved.
class ItemTagsDialog extends ConsumerStatefulWidget {
  const ItemTagsDialog({super.key, required this.item});
  final ItemDetail item;

  @override
  ConsumerState<ItemTagsDialog> createState() => _ItemTagsDialogState();
}

class _ItemTagsDialogState extends ConsumerState<ItemTagsDialog> {
  late final _tags = TagsEditor(widget.item.tags);

  @override
  void dispose() {
    _tags.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<bool>(
    title: 'Tags',
    submitLabel: 'Save',
    onSubmit: () async {
      await ref
          .read(apiProvider)
          .items
          .updateItem(
            id: widget.item.id,
            body: ItemPatch(tags: _tags.value),
          );
      return true;
    },
    children: [TagsField(_tags, autofocus: true)],
  );
}

/// Every tag, to rename or delete.
class ManageTagsDialog extends ConsumerWidget {
  const ManageTagsDialog({super.key});

  Future<void> _rename(BuildContext context, WidgetRef ref, Tag tag) async {
    final name = await showDialog<String>(context: context, builder: (_) => _RenameDialog(tag));
    if (name == null) return;
    if (ref.read(itemsQueryProvider).tag == tag.name) ref.read(itemsQueryProvider.notifier).setTag(name);
    refreshInventory(ref.invalidate);
  }

  Future<void> _delete(BuildContext context, WidgetRef ref, Tag tag) async {
    final ok = await confirm(
      context,
      title: 'Delete this tag?',
      message: tag.itemCount == 0
          ? 'No items have "${tag.name}".'
          : 'This takes "${tag.name}" off ${plural(tag.itemCount, 'item')}. The items stay.',
      action: 'Delete tag',
      destructive: true,
    );
    if (!ok || !context.mounted) return;
    await attempt(context, () async {
      await ref.read(apiProvider).tags.deleteTag(id: tag.id);
      if (ref.read(itemsQueryProvider).tag == tag.name) ref.read(itemsQueryProvider.notifier).setTag(null);
      refreshInventory(ref.invalidate);
    });
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tags = ref.watch(tagsProvider).value ?? const <Tag>[];
    return AlertDialog(
      title: const Text('Edit tags'),
      contentPadding: const EdgeInsets.symmetric(vertical: 12),
      content: SizedBox(
        width: 400,
        child: tags.isEmpty
            ? const Padding(
                padding: EdgeInsets.symmetric(horizontal: 24),
                child: Text('No tags yet. Add some to an item first.'),
              )
            : ListView(
                shrinkWrap: true,
                children: [
                  for (final tag in tags)
                    ListTile(
                      contentPadding: const EdgeInsets.only(left: 24, right: 12),
                      title: Text(tag.name),
                      subtitle: Text(plural(tag.itemCount, 'item')),
                      trailing: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          IconButton(
                            tooltip: 'Rename ${tag.name}',
                            icon: const Icon(Icons.edit_outlined, size: 20),
                            onPressed: () => _rename(context, ref, tag),
                          ),
                          IconButton(
                            tooltip: 'Delete ${tag.name}',
                            icon: const Icon(Icons.delete_outline, size: 20),
                            onPressed: () => _delete(context, ref, tag),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('Done'))],
    );
  }
}

/// Pops with the new name.
class _RenameDialog extends ConsumerStatefulWidget {
  const _RenameDialog(this.tag);
  final Tag tag;

  @override
  ConsumerState<_RenameDialog> createState() => _RenameDialogState();
}

class _RenameDialogState extends ConsumerState<_RenameDialog> {
  late final _name = TextEditingController(text: widget.tag.name);

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<String>(
    title: 'Rename tag',
    submitLabel: 'Rename',
    onSubmit: () async {
      final name = _name.text.trim();
      await ref
          .read(apiProvider)
          .tags
          .renameTag(
            id: widget.tag.id,
            body: RenameTagRequest(name: name),
          );
      return name;
    },
    children: [
      Field(
        _name,
        'Name',
        required: true,
        autofocus: true,
        validator: (v) => v.length > 50 ? 'Use at most 50 characters' : null,
      ),
    ],
  );
}
