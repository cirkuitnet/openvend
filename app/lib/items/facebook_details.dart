import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/errors.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'ebay_details.dart';

/// Category and condition for one listing on Facebook. Null when cancelled.
Future<ListingAnswers?> showFacebookDetails(BuildContext context, ItemFacts facts, PostingDetailsInput? details) =>
    showDialog<ListingAnswers>(
      context: context,
      barrierDismissible: false,
      builder: (_) => _FacebookDetailsDialog(facts, details),
    );

class _FacebookDetailsDialog extends ConsumerStatefulWidget {
  const _FacebookDetailsDialog(this.facts, this.details);
  final ItemFacts facts;
  final PostingDetailsInput? details;

  @override
  ConsumerState<_FacebookDetailsDialog> createState() => _FacebookDetailsDialogState();
}

class _FacebookDetailsDialogState extends ConsumerState<_FacebookDetailsDialog> {
  FacebookForm? _form;
  String? _category;
  String? _condition;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      final form = await ref
          .read(apiProvider)
          .facebook
          .prepareFacebookListing(
            body: PrepareFacebookListingRequest(
              title: widget.facts.title,
              condition: (value: widget.facts.condition),
              category: (value: widget.facts.category),
              details: widget.details,
            ),
          );
      if (!mounted) return;
      setState(() {
        _form = form;
        _category = form.details.categoryId;
        _condition = form.details.conditionId;
      });
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    }
  }

  Widget _choice(String label, String? value, List<String> options, void Function(String?) set) =>
      DropdownButtonFormField<String>(
        initialValue: options.contains(value) ? value : null,
        isExpanded: true,
        decoration: InputDecoration(labelText: label),
        items: [for (final o in options) DropdownMenuItem(value: o, child: Text(o))],
        onChanged: (v) => setState(() => set(v)),
      );

  @override
  Widget build(BuildContext context) {
    final form = _form;
    return AlertDialog(
      title: const Text('Facebook details'),
      scrollable: true,
      content: SizedBox(
        width: 480,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 16,
          children: [
            if (_error case final error?) ...[
              ErrorNote(error),
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton(onPressed: _load, child: const Text('Try again')),
              ),
            ] else if (form == null)
              const LoadingState()
            else ...[
              _choice('Category on Facebook', _category, form.categories, (v) => _category = v),
              _choice('Condition on Facebook', _condition, form.conditions, (v) => _condition = v),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
        FilledButton(
          onPressed: form == null
              ? null
              : () => Navigator.pop<ListingAnswers>(context, (
                  details: PostingDetailsInput(categoryId: _category, categoryName: _category, conditionId: _condition),
                  missing: [if (_condition == null) 'a condition'],
                )),
          child: const Text('Done'),
        ),
      ],
    );
  }
}
