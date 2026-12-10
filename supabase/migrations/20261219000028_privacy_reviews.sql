-- Privacy policy: says that reviews (stars, text, photos, chosen display name) are public once checked.
-- Added right after the newsletter line of section 1; if the owner rewrote the text and that line is gone, the
-- paragraph is added at the end instead. Never added twice.

update public.pages set body = jsonb_set(body, '{ar}', to_jsonb(
  case when position('- **عند الاشتراك في النشرة:** بريدك الإلكتروني فقط.' in body->>'ar') > 0
    then replace(body->>'ar', '- **عند الاشتراك في النشرة:** بريدك الإلكتروني فقط.', '- **عند الاشتراك في النشرة:** بريدك الإلكتروني فقط.' || E'\n' || '- **عند تقييم منتج (اختياري، بعد استلام الطلبية):** النجوم ورأيك والصور التي تضيفها والاسم الذي تختاره للعرض. **تُنشر للعموم** في صفحة المنتج بعد مراجعتنا، دون هاتف أو عنوان (نخفي أي رقم هاتف مكتوب في النص). يمكنك طلب حذف تقييمك في أي وقت عبر صفحة «تواصل معنا».')
    else (body->>'ar') || E'\n\n' || '- **عند تقييم منتج (اختياري، بعد استلام الطلبية):** النجوم ورأيك والصور التي تضيفها والاسم الذي تختاره للعرض. **تُنشر للعموم** في صفحة المنتج بعد مراجعتنا، دون هاتف أو عنوان (نخفي أي رقم هاتف مكتوب في النص). يمكنك طلب حذف تقييمك في أي وقت عبر صفحة «تواصل معنا».' end))
where slug = 'privacy' and coalesce(body->>'ar', '') <> '' and position('- **عند تقييم منتج' in body->>'ar') = 0;

update public.pages set body = jsonb_set(body, '{fr}', to_jsonb(
  case when position('- **À l''inscription à la newsletter :** votre e-mail uniquement.' in body->>'fr') > 0
    then replace(body->>'fr', '- **À l''inscription à la newsletter :** votre e-mail uniquement.', '- **À l''inscription à la newsletter :** votre e-mail uniquement.' || E'\n' || '- **Quand vous notez un article (facultatif, après réception de la commande) :** la note, votre avis, les photos ajoutées et le nom que vous choisissez d''afficher. Ils sont **publiés** sur la page du produit après vérification, sans téléphone ni adresse (tout numéro écrit dans le texte est masqué). Vous pouvez demander la suppression de votre avis à tout moment via la page « Contact ».')
    else (body->>'fr') || E'\n\n' || '- **Quand vous notez un article (facultatif, après réception de la commande) :** la note, votre avis, les photos ajoutées et le nom que vous choisissez d''afficher. Ils sont **publiés** sur la page du produit après vérification, sans téléphone ni adresse (tout numéro écrit dans le texte est masqué). Vous pouvez demander la suppression de votre avis à tout moment via la page « Contact ».' end))
where slug = 'privacy' and coalesce(body->>'fr', '') <> '' and position('- **Quand vous notez un article' in body->>'fr') = 0;

update public.pages set body = jsonb_set(body, '{en}', to_jsonb(
  case when position('- **When you join the newsletter:** your email only.' in body->>'en') > 0
    then replace(body->>'en', '- **When you join the newsletter:** your email only.', '- **When you join the newsletter:** your email only.' || E'\n' || '- **When you rate an item (optional, after delivery):** your stars, review, the photos you add and the name you choose to show. They are **published** on the product page after we check them, without your phone or address (any phone number written in the text is hidden). You can ask us to delete your review at any time through the Contact page.')
    else (body->>'en') || E'\n\n' || '- **When you rate an item (optional, after delivery):** your stars, review, the photos you add and the name you choose to show. They are **published** on the product page after we check them, without your phone or address (any phone number written in the text is hidden). You can ask us to delete your review at any time through the Contact page.' end))
where slug = 'privacy' and coalesce(body->>'en', '') <> '' and position('- **When you rate an item' in body->>'en') = 0;
