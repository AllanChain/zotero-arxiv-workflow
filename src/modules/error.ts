export function catchError(
  target: any,
  propertyKey: string | symbol,
  descriptor: PropertyDescriptor,
) {
  const original = descriptor.value;
  descriptor.value = function (...args: any) {
    try {
      ztoolkit.log(`Calling ${target.name}.${String(propertyKey)}`);
      const result = original.apply(this, args);
      if (result && typeof result.then === "function") {
        return result.then(undefined, (e: unknown) => {
          ztoolkit.log(`Error in ${target.name}.${String(propertyKey)}`, e);
          throw e;
        });
      }
      return result;
    } catch (e) {
      ztoolkit.log(`Error in ${target.name}.${String(propertyKey)}`, e);
      throw e;
    }
  };
  return descriptor;
}
