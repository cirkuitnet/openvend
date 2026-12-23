import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../theme.dart';

/// A photo from the server, or from a marketplace (review screens). Marketplace hosts don't
/// send CORS headers, so those use a plain <img> element.
class PhotoView extends StatelessWidget {
  const PhotoView(this.url, {super.key, this.fit = BoxFit.cover, this.label});
  final String? url;
  final BoxFit fit;
  final String? label;

  @override
  Widget build(BuildContext context) {
    final placeholder = ColoredBox(
      color: context.colors.surfaceContainerHighest,
      child: Center(child: Icon(Icons.photo_outlined, color: context.colors.outline)),
    );
    if (url == null) return placeholder;
    return Image.network(
      absoluteUrl(url!),
      fit: fit,
      semanticLabel: label,
      excludeFromSemantics: label == null,
      webHtmlElementStrategy: url!.startsWith('/') ? WebHtmlElementStrategy.never : WebHtmlElementStrategy.prefer,
      errorBuilder: (_, _, _) => placeholder,
      frameBuilder: (_, child, frame, sync) =>
          sync || frame != null ? child : ColoredBox(color: context.colors.surfaceContainerHighest),
    );
  }
}
