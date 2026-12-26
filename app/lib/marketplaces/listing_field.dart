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

/// One question of a marketplace: a menu, or a text field when there is nothing to choose from.
class ListingFieldInput extends StatelessWidget {
  const ListingFieldInput(
    this.field, {
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.dense = false,
  });
  final ListingField field;
  final String label;
  final String? value;
  final ValueChanged<String?> onChanged;
  final bool dense;

  @override
  Widget build(BuildContext context) {
    final decoration = InputDecoration(labelText: label, isDense: dense);
    if (field.options.isEmpty) {
      return TextFormField(
        initialValue: value,
        decoration: decoration,
        textCapitalization: TextCapitalization.sentences,
        onChanged: (v) => onChanged(v.trim().isEmpty ? null : v.trim()),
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
