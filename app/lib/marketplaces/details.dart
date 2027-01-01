import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/errors.dart';
import '../core/marketplaces.dart';
import '../widgets/dialogs.dart';
import '../widgets/states.dart';
import 'listing_field.dart';

/// What the form says about an item, for a marketplace to find a category and answers from.
/// [id] is null for one that isn't saved yet.
typedef ItemFacts = ({
  String? id,
  String title,
  String? description,
  String? brand,
  String? size,
  String? condition,
  String? category,
});

/// What someone settled on, and what the marketplace still asks for.
typedef ListingAnswers = ({PostingDetailsInput details, List<String> missing});

/// Asks what a marketplace wants to know about an item. Null when cancelled.
///
/// With [onSave], the item goes up with these answers: it takes no less than what the marketplace needs, and
/// stays open while they are saved and when that fails.
typedef AskDetails = Future<ListingAnswers?> Function(
  BuildContext context,
  String marketplace,
  ItemFacts facts,
  PostingDetailsInput? details, {
  Future<void> Function(ListingAnswers answers)? onSave,
});

/// The last part of "Clothing > Women > Coats".
String categoryLeaf(String path) => path.split(' > ').last;

/// Draws the fields the server says a marketplace has.
Future<ListingAnswers?> showListingDetails(
  BuildContext context,
  String marketplace,
  ItemFacts facts,
  PostingDetailsInput? details,
) => showDialog<ListingAnswers>(
  context: context,
  barrierDismissible: false,
  builder: (_) => _DetailsDialog(marketplace, facts, details),
);

/// With the answers to look at as the person's own, now that they did.
PostingDetailsInput _seen(PostingDetailsInput details) => PostingDetailsInput.fromJson({
  ...details.toJson()..remove('check'),
  'suggested': ?details.suggested?.where((name) => !(details.check?.contains(name) ?? false)).toList(),
});

class _DetailsDialog extends ConsumerStatefulWidget {
  const _DetailsDialog(this.marketplace, this.facts, this.details);
  final String marketplace;
  final ItemFacts facts;
  final PostingDetailsInput? details;

  @override
  ConsumerState<_DetailsDialog> createState() => _DetailsDialogState();
}

class _DetailsDialogState extends ConsumerState<_DetailsDialog> {
  ListingForm? _form;
  late PostingDetailsInput _details;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() => _error = null);
    try {
      final facts = widget.facts;
      final form = await ref
          .read(apiProvider)
          .marketplaces
          .prepareListing(
            id: widget.marketplace,
            body: PrepareListingRequest(
              title: facts.title,
              brand: (value: facts.brand),
              size: (value: facts.size),
              condition: (value: facts.condition),
              category: (value: facts.category),
              details: widget.details,
            ),
          );
      if (!mounted) return;
      setState(() {
        _form = form;
        _details = PostingDetailsInput.fromJson(form.details.toJson());
      });
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final form = _form;
    final name = ref.watch(marketsProvider).name(widget.marketplace);
    return AlertDialog(
      title: Text('$name details'),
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
              for (final f in form.fields)
                ListingFieldInput(
                  f,
                  label: '${f.label} on $name',
                  value: answerTo(f, _details),
                  help: (_details.check?.contains(f.id) ?? false) ? 'Filled in by AI. Please check.' : null,
                  onChanged: (v) => setState(() => _details = withAnswer(_details, f, v)),
                ),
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
                  // Seen, with the note above them.
                  details: _seen(_details),
                  missing: [
                    for (final f in form.fields)
                      if (answerTo(f, _details) == null) ?f.needs,
                  ],
                )),
          child: const Text('Done'),
        ),
      ],
    );
  }
}
