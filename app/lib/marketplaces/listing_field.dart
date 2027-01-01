import 'package:material_ui/material_ui.dart';

import '../core/api.dart';

/// Where the answer to a marketplace's question is kept: the category and condition have their own
/// place, anything else is an aspect.
String? answerTo(ListingField field, PostingDetailsInput details) => switch (field.id) {
  'category' => details.categoryId,
  'condition' => details.conditionId,
  final id => details.aspects?[id]?.firstOrNull,
};

PostingDetailsInput withAnswer(PostingDetailsInput details, ListingField field, String? answer) {
  final json = details.toJson();
  // It is a person's answer now.
  for (final marks in ['suggested', 'check']) {
    if (json[marks] case final List<Object?> names) json[marks] = [...names.where((n) => n != field.id)];
  }
  void put(String key, Object? value) => value == null ? json.remove(key) : json[key] = value;
  switch (field.id) {
    case 'category':
      put('categoryId', answer);
      put('categoryName', field.options.where((o) => o.id == answer).firstOrNull?.name ?? answer);
    case 'condition':
      put('conditionId', answer);
    case final id:
      put('aspects', {
        ...?details.aspects,
        id: [?answer],
      });
  }
  return PostingDetailsInput.fromJson(json);
}

/// From this many options on, a menu can be searched.
const _searchFrom = 30;

/// One question of a marketplace: a menu, or a text field when there is nothing to choose from.
class ListingFieldInput extends StatelessWidget {
  const ListingFieldInput(
    this.field, {
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.dense = false,
    this.help,
  });
  final ListingField field;
  final String label;
  final String? value;
  final ValueChanged<String?> onChanged;
  final bool dense;
  final String? help;

  @override
  Widget build(BuildContext context) {
    final decoration = InputDecoration(labelText: label, isDense: dense, helperText: help);
    if (field.options.isEmpty) {
      return TextFormField(
        initialValue: value,
        decoration: decoration,
        textCapitalization: TextCapitalization.sentences,
        onChanged: (v) => onChanged(v.trim().isEmpty ? null : v.trim()),
      );
    }
    // Too many to scroll through: type a few letters to narrow them down.
    if (field.options.length > _searchFrom) {
      final chosen = field.options.where((o) => o.id == value).firstOrNull;
      return Semantics(
        button: true,
        child: InkWell(
          onTap: () async {
            final picked = await showDialog<({String? id})>(
              context: context,
              builder: (_) => _SearchDialog(label, field.options, chosen?.id),
            );
            if (picked != null) onChanged(picked.id);
          },
          child: InputDecorator(
            isEmpty: chosen == null,
            decoration: decoration.copyWith(suffixIcon: const Icon(Icons.arrow_drop_down)),
            child: chosen == null ? null : Text(chosen.name, maxLines: 1, overflow: TextOverflow.ellipsis),
          ),
        ),
      );
    }
    return DropdownButtonFormField<String>(
      initialValue: field.options.any((o) => o.id == value) ? value : null,
      isExpanded: true,
      isDense: true,
      decoration: decoration,
      items: [for (final o in field.options) DropdownMenuItem(value: o.id, child: Text(o.name))],
      onChanged: onChanged,
    );
  }
}

/// A long list with a search box above it: the whole screen on a phone, where a menu has no room.
class _SearchDialog extends StatefulWidget {
  const _SearchDialog(this.title, this.options, this.chosen);
  final String title;
  final List<ListingOption> options;
  final String? chosen;

  @override
  State<_SearchDialog> createState() => _SearchDialogState();
}

class _SearchDialogState extends State<_SearchDialog> {
  String _typed = '';

  /// Every word typed is somewhere in the name: "women shoes" finds "Women > Shoes".
  List<ListingOption> get _found {
    final words = _typed.toLowerCase().split(RegExp(r'[^a-z0-9]+')).where((w) => w.isNotEmpty).toList();
    if (words.isEmpty) return widget.options;
    return [
      for (final o in widget.options)
        if (words.every(o.name.toLowerCase().contains)) o,
    ];
  }

  @override
  Widget build(BuildContext context) {
    final found = _found;
    final body = Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 4, 0),
          child: Row(
            children: [
              Expanded(child: Text(widget.title, style: Theme.of(context).textTheme.titleLarge)),
              if (widget.chosen != null)
                TextButton(onPressed: () => Navigator.pop(context, (id: null)), child: const Text('Clear')),
              IconButton(tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.pop(context)),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: TextField(
            autofocus: true,
            textInputAction: TextInputAction.search,
            decoration: const InputDecoration(hintText: 'Search', prefixIcon: Icon(Icons.search)),
            onChanged: (v) => setState(() => _typed = v),
          ),
        ),
        Expanded(
          child: found.isEmpty
              ? const Center(child: Text('No match'))
              : ListView.builder(
                  itemCount: found.length,
                  itemBuilder: (context, i) => ListTile(
                    title: Text(found[i].name),
                    selected: found[i].id == widget.chosen,
                    trailing: found[i].id == widget.chosen ? const Icon(Icons.check) : null,
                    onTap: () => Navigator.pop(context, (id: found[i].id)),
                  ),
                ),
        ),
      ],
    );
    if (MediaQuery.sizeOf(context).width < 600) return Dialog.fullscreen(child: SafeArea(child: body));
    return Dialog(
      child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 480, maxHeight: 560), child: body),
    );
  }
}
