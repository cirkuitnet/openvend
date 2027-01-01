import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import 'option_search.dart';

/// Where the answer to a marketplace's question is kept: the category and condition have their own
/// place, anything else is an aspect.
String? answerTo(ListingField field, PostingDetailsInput details) => switch (field.id) {
  'category' => details.categoryId,
  'condition' => details.conditionId,
  final id => details.aspects?[id]?.firstOrNull,
};

PostingDetailsInput withAnswer(PostingDetailsInput details, ListingField field, ListingOption? answer) {
  final json = details.toJson();
  // It is a person's answer now.
  for (final marks in ['suggested', 'check']) {
    if (json[marks] case final List<Object?> names) json[marks] = [...names.where((n) => n != field.id)];
  }
  void put(String key, Object? value) => value == null ? json.remove(key) : json[key] = value;
  switch (field.id) {
    case 'category':
      put('categoryId', answer?.id);
      put('categoryName', answer?.name);
    case 'condition':
      put('conditionId', answer?.id);
    case final id:
      put('aspects', {
        ...?details.aspects,
        id: [?answer?.id],
      });
  }
  return PostingDetailsInput.fromJson(json);
}

/// From this many options on, a menu can be searched.
const _searchFrom = 30;

/// One question of a marketplace: a menu, or a text field when there is nothing to choose from. With [find],
/// its options are only the first ideas, and more turn up while someone types.
class ListingFieldInput extends StatelessWidget {
  const ListingFieldInput(
    this.field, {
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.dense = false,
    this.help,
    this.valueName,
    this.find,
    this.canClear = true,
  });
  final ListingField field;
  final String label;
  final String? value;

  /// What [value] is called, for one that isn't among the options.
  final String? valueName;
  final ValueChanged<ListingOption?> onChanged;
  final FindOptions? find;
  final bool canClear;
  final bool dense;
  final String? help;

  @override
  Widget build(BuildContext context) {
    final decoration = InputDecoration(labelText: label, isDense: dense, helperText: help);
    if (field.options.isEmpty && find == null) {
      return TextFormField(
        initialValue: value,
        decoration: decoration,
        textCapitalization: TextCapitalization.sentences,
        onChanged: (v) => onChanged(v.trim().isEmpty ? null : ListingOption(id: v.trim(), name: v.trim())),
      );
    }
    // Too many to scroll through: type a few letters to narrow them down.
    if (find != null || field.options.length > _searchFrom) {
      final chosen =
          field.options.where((o) => o.id == value).firstOrNull ??
          (value != null && valueName != null ? ListingOption(id: value!, name: valueName!) : null);
      return Semantics(
        button: true,
        child: InkWell(
          onTap: () async {
            final picked = await searchOptions(
              context,
              title: label,
              options: field.options,
              chosen: chosen?.id,
              find: find,
              canClear: canClear,
            );
            if (picked != null) onChanged(picked.option);
          },
          child: InputDecorator(
            isEmpty: chosen == null,
            decoration: decoration.copyWith(suffixIcon: const Icon(Icons.arrow_drop_down)),
            child: chosen == null
                ? null
                : Text(categoryShort(chosen.name), maxLines: 2, overflow: TextOverflow.ellipsis),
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
      onChanged: (id) => onChanged(field.options.where((o) => o.id == id).firstOrNull),
    );
  }
}
